import { createHash } from 'node:crypto';
import type { DatabaseClient } from '@/lib/clients/database-client';
import { ProxmoxClient } from '@/lib/clients/proxmox-client';
import type { ProxmoxConnection } from '@/lib/config/proxmox-config';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import type { ConnectListener } from '@/lib/database/pg-listener';
import { timeLimitedPool } from '@/lib/database/query-time-limit';
import {
  PROXMOX_CONNECTIONS_NOTIFY_CHANNEL,
  ProxmoxConnectionRepository,
  type ProxmoxConnectionForWorker,
  type ProxmoxConnectionSettings,
} from '@/lib/database/repositories/proxmox-connection-repository';
import type { ProxmoxStateRepository } from '@/lib/database/repositories/proxmox-state-repository';
import { abortableSleep } from '@/lib/utils/abortable-sleep';
import {
  ProxmoxCollector,
  proxmoxConnectionId,
  type ProxmoxClientProvider,
  type ProxmoxCollectorDeps,
} from './collectors/proxmox-collector';
import { HostsListener } from './hosts-listener';

export type ProxmoxCollectorFactory = (connection: ProxmoxConnection, controller: AbortController) => ProxmoxCollector;

export const PROXMOX_RECONCILE_INTERVAL_MS = 60_000;
export const PROXMOX_RECONCILE_RETRY_MS = 5_000;

interface Entry {
  controller: AbortController;
  collector: ProxmoxCollector;
  runner: Promise<void>;
  connection: ProxmoxConnection;
  identity: string;
  onGlobalAbort: () => void;
}

function settingsIdentity(settings: ProxmoxConnectionSettings): string {
  return JSON.stringify([settings.host, settings.port, settings.tokenId, settings.allowSelfSignedCerts]);
}

/** A renamed connection, or a secret re-encrypted by key rotation, keeps its running collector. */
function identityFor(connection: ProxmoxConnection): string {
  const secretHash = createHash('sha256').update(connection.tokenSecret).digest('hex');
  return JSON.stringify([settingsIdentity(connection), secretHash]);
}

export interface ProxmoxConnectionManagerHooks {
  /** Clears state a stopped collector wrote after its connection's row was deleted. */
  removeOrphanStates?: () => Promise<void>;
  /** Records that this worker cannot decrypt a connection's secret, so the page does not read it as collecting. */
  recordKeyUnreadable?: (saved: ProxmoxConnectionSettings) => Promise<void>;
}

/** One collector per saved Proxmox connection. `reconcile` serialises through a chain, so a notify and the periodic pass cannot race. */
export class ProxmoxConnectionManager implements AsyncDisposable {
  private readonly entries = new Map<number, Entry>();
  /** Settings identity each unreadable connection was marked under, so an edit that clears its state marks it again. */
  private readonly markedUnreadable = new Map<number, string>();
  /** Listing is tried every few seconds, so only the first failure of a row is logged. */
  private listingFailed = false;
  private readonly loopController = new AbortController();
  private chain: Promise<boolean> = Promise.resolve(true);

  constructor(
    private readonly globalSignal: AbortSignal,
    private readonly listConnections: () => Promise<ProxmoxConnectionForWorker[]>,
    private readonly createCollector: ProxmoxCollectorFactory,
    private readonly hooks: ProxmoxConnectionManagerHooks = {},
  ) {}

  collectors(): ProxmoxCollector[] {
    return [...this.entries.values()].map((entry) => entry.collector);
  }

  runners(): Promise<void>[] {
    return [...this.entries.values()].map((entry) => entry.runner);
  }

  /** Resolves false when the pass could not finish, so the periodic loop retries sooner. */
  reconcile(): Promise<boolean> {
    const next = this.chain.then(() => this.reconcileOnce());
    this.chain = next.catch(() => false);
    return next;
  }

  /** Reconciles every `intervalMs`, or `retryMs` after a failed pass, so a lost notify still stops a removed connection. */
  async runPeriodicReconcile(
    intervalMs = PROXMOX_RECONCILE_INTERVAL_MS,
    retryMs = PROXMOX_RECONCILE_RETRY_MS,
    lastPassOk = true,
  ): Promise<void> {
    const signal = AbortSignal.any([this.globalSignal, this.loopController.signal]);
    let ok = lastPassOk;
    while (!signal.aborted) {
      try {
        await abortableSleep(ok ? intervalMs : retryMs, signal);
      } catch {
        return;
      }
      ok = await this.reconcile().catch(() => false);
    }
  }

  private async reconcileOnce(): Promise<boolean> {
    if (this.globalSignal.aborted) return true;
    let saved: ProxmoxConnectionForWorker[];
    try {
      saved = await this.listConnections();
    } catch (err) {
      if (!this.listingFailed) console.error('[ProxmoxConnectionManager] listing Proxmox connections failed, trying again:', err instanceof Error ? err.message : err);
      this.listingFailed = true;
      return false;
    }
    this.listingFailed = false;
    let ok = true;
    const byId = new Map(saved.map((entry) => [entry.saved.id, entry]));
    for (const [id, entry] of [...this.entries]) {
      const next = byId.get(id);
      // A secret this worker cannot decrypt keeps the collector that already runs, while it still points where it did.
      if (next && next.connection === null && settingsIdentity(next.saved) === settingsIdentity(entry.connection)) continue;
      if (!next?.connection || identityFor(next.connection) !== entry.identity) await this.remove(id);
    }
    for (const id of [...this.markedUnreadable.keys()]) {
      if (byId.get(id)?.connection !== null) this.markedUnreadable.delete(id);
    }
    for (const entry of saved) {
      if (entry.connection) {
        if (!this.entries.has(entry.saved.id)) this.add(entry.connection);
      } else if (!this.entries.has(entry.saved.id) && !(await this.markUnreadable(entry.saved))) {
        ok = false;
      }
    }
    try {
      await this.hooks.removeOrphanStates?.();
    } catch (err) {
      console.error('[ProxmoxConnectionManager] clearing the state of removed connections failed:', err instanceof Error ? err.message : err);
      ok = false;
    }
    return ok;
  }

  private async markUnreadable(saved: ProxmoxConnectionSettings): Promise<boolean> {
    const identity = settingsIdentity(saved);
    if (this.markedUnreadable.get(saved.id) === identity) return true;
    try {
      await this.hooks.recordKeyUnreadable?.(saved);
      this.markedUnreadable.set(saved.id, identity);
      return true;
    } catch (err) {
      console.error(`[ProxmoxConnectionManager] recording that ${saved.name}'s secret is unreadable failed:`, err instanceof Error ? err.message : err);
      return false;
    }
  }

  private add(connection: ProxmoxConnection): void {
    if (this.globalSignal.aborted) return;
    const controller = new AbortController();
    const onGlobalAbort = () => controller.abort();
    this.globalSignal.addEventListener('abort', onGlobalAbort, { once: true });
    const collector = this.createCollector(connection, controller);
    const runner = collector.run().catch((err) => {
      console.error(`[ProxmoxConnectionManager] ${collector.name} exited with error:`, err instanceof Error ? err.message : err);
    });
    console.info(`[ProxmoxConnectionManager] started collection for ${connection.name} (${connection.host}:${connection.port})`);
    this.entries.set(connection.id, { controller, collector, runner, connection, identity: identityFor(connection), onGlobalAbort });
  }

  private async remove(id: number): Promise<void> {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    console.info(`[ProxmoxConnectionManager] stopping ${entry.collector.name}`);
    this.globalSignal.removeEventListener('abort', entry.onGlobalAbort);
    entry.controller.abort(new DOMException('Proxmox connection removed', 'AbortError'));
    await entry.runner;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.loopController.abort();
    await Promise.all([...this.entries.keys()].map((id) => this.remove(id)));
  }
}

const newProxmoxClient: ProxmoxClientProvider = { getClient: (config) => new ProxmoxClient(config) };

export function createProxmoxCollectorFactory(
  db: DatabaseClient,
  workerConfig: WorkerConfig,
  deps: ProxmoxCollectorDeps,
  pollIntervalMs: () => number,
): ProxmoxCollectorFactory {
  return (connection, controller) => new ProxmoxCollector(db, workerConfig, connection, pollIntervalMs(), deps, controller);
}

/** Starts one collector per saved connection and reconciles them on every `proxmox_connections_change` notify and once a minute. */
export async function startProxmoxCollection(
  db: DatabaseClient,
  workerConfig: WorkerConfig,
  keyring: MasterKeyring,
  states: ProxmoxStateRepository,
  pollIntervalMs: () => number,
  signal: AbortSignal,
  stack: AsyncDisposableStack,
  connectListener?: ConnectListener,
): Promise<ProxmoxConnectionManager> {
  const connections = new ProxmoxConnectionRepository(timeLimitedPool(db.getPool()), keyring);
  const manager = stack.use(
    new ProxmoxConnectionManager(
      signal,
      () => connections.listForWorker(),
      createProxmoxCollectorFactory(db, workerConfig, { clientProvider: newProxmoxClient, stateStore: states }, pollIntervalMs),
      {
        removeOrphanStates: () => states.removeOrphans(),
        recordKeyUnreadable: (saved) => states.record({
          connectionId: proxmoxConnectionId(saved),
          host: saved.host,
          port: saved.port,
          state: 'key_unreadable',
          reason: 'token secret not decryptable with the master keys this worker loaded',
          lastSuccessAt: null,
        }),
      },
    ),
  );
  const listener = stack.use(new HostsListener(async () => { await manager.reconcile(); }, signal, PROXMOX_CONNECTIONS_NOTIFY_CHANNEL, connectListener));
  await listener.start();
  const firstPassOk = await manager.reconcile();
  void manager.runPeriodicReconcile(PROXMOX_RECONCILE_INTERVAL_MS, PROXMOX_RECONCILE_RETRY_MS, firstPassOk);
  return manager;
}
