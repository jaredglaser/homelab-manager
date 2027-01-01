import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';
import type { StackContainer, StackStatusEntry } from '@/types/stacks';
import { zDeployChangeOutcome, type DeployChangeOutcome } from '@/lib/deploy/types';
import type {
  DockerContainerEventRow,
  DockerContainerEventUpsertRow,
} from '@/lib/database/repositories/docker-container-event-repository';
import { notifyPayloadToInventory, rowToInventory } from '@/lib/docker/docker-inventory-broadcast-service';
import { listenWithReconnect, type ListenerConnection, type PgListener } from '@/lib/database/pg-listener';
import { connectServerListener, getServerPool } from '@/lib/database/snapshot-broadcaster';

/** Discriminated union for events sent to WebSocket subscribers. */
export type StackBroadcastEvent =
  | { type: 'status'; entries: StackStatusEntry[] }
  | { type: 'deploy_changed'; stack: string; host: string; outcome?: DeployChangeOutcome }
  /** The page or the server was away for a while, so deploys may have changed without a deploy_changed. */
  | { type: 'deploys_missed' };

type StackBroadcastCallback = (event: StackBroadcastEvent) => void;

export interface StackStatusBroadcastServiceDeps {
  connect?: () => Promise<ListenerConnection>;
  loadSnapshot?: () => Promise<DockerInventorySnapshotContainer[]>;
}

const SERVICE_NAME = 'StackStatusBroadcastService';
const CONTAINER_CHANNEL = 'docker_container_change';
const DEPLOY_CHANNEL = 'deploy_change';

function toStackContainer(inv: DockerInventorySnapshotContainer): StackContainer {
  const sk = inv.serviceKey && inv.serviceKey.length > 0 ? inv.serviceKey : null;
  // serviceKey is "project/service" from compose labels; docker compose needs only the service part.
  const service = sk?.includes('/') ? (sk.split('/')[1] || null) : sk;
  return {
    id: inv.containerId,
    name: inv.name,
    status: inv.state,
    image: inv.image,
    service,
    ports: inv.ports,
    mounts: inv.mounts,
  };
}

function toStackEntry(host: string, stack: string, containers: DockerInventorySnapshotContainer[]): StackStatusEntry {
  return {
    host,
    stack,
    containers: containers.map(toStackContainer),
    updated_at: new Date(Math.max(...containers.map((c) => c.updatedAt.getTime()))).toISOString(),
  };
}

/**
 * Returns a stable map key for a (host, composeProject) pair.
 * Using '/' separator: same convention as entity IDs throughout the codebase.
 */
function stackKey(host: string, composeProject: string): string {
  return `${host}/${composeProject}`;
}

/** A malformed or partial outcome is dropped rather than forwarded half-populated. */
function parseDeployChangeOutcome(raw: unknown): DeployChangeOutcome | undefined {
  const parsed = zDeployChangeOutcome.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function defaultLoadSnapshot(): Promise<DockerInventorySnapshotContainer[]> {
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  const repo = new DockerContainerEventRepository(await getServerPool());
  const rows: DockerContainerEventRow[] = await repo.getCurrentSnapshot();
  return rows
    .filter((row): row is DockerContainerEventUpsertRow => row.eventType === 'upsert')
    .map(rowToInventory);
}

/**
 * Server-side broadcast service for stack status changes.
 *
 * Derives stack state from docker_container_events grouped by compose_project.
 * Listens on two PostgreSQL NOTIFY channels:
 *   - 'docker_container_change': updates the affected stack in memory and broadcasts it.
 *   - 'deploy_change': forwards deploy lifecycle events as-is (written directly by the deploy pipeline).
 * After each (re)LISTEN it reloads every stack and sends them all, so a change made while the
 * database connection was down still reaches an open page. Deploys are not part of that, so
 * 'deploys_missed' tells the page to read them again. A new subscriber gets it too, because it can be
 * a page that lost its connection.
 *
 * Auto-starts on first subscriber, auto-stops on last unsubscribe.
 */
export class StackStatusBroadcastService {
  private readonly subscribers = new Set<StackBroadcastCallback>();
  private listening: AbortController | null = null;
  private listener: PgListener | null = null;
  /** True once stackContainers holds a loaded snapshot for the current listening run. */
  private seeded = false;
  private lastReloadFailed = false;
  /** Container changes that arrived during a reload, applied again on top of the reloaded snapshot. */
  private arrivedDuringReload: Record<string, unknown>[] | null = null;

  /** In-memory map from 'host/stack' → per-container inventory for that stack. */
  private readonly stackContainers = new Map<string, Map<string, DockerInventorySnapshotContainer>>();

  private readonly connect: () => Promise<ListenerConnection>;
  private readonly loadSnapshot: () => Promise<DockerInventorySnapshotContainer[]>;

  constructor(deps: StackStatusBroadcastServiceDeps = {}) {
    this.connect = deps.connect ?? connectServerListener;
    this.loadSnapshot = deps.loadSnapshot ?? defaultLoadSnapshot;
  }

  subscribe(callback: StackBroadcastCallback): () => void {
    this.subscribers.add(callback);

    if (this.listening === null) {
      this.startListening();
    } else if (this.seeded) {
      this.send(callback, { type: 'status', entries: this.buildInitPayloadFromMemory() });
      this.send(callback, { type: 'deploys_missed' });
    } else if (this.lastReloadFailed) {
      this.listener?.requestResync();
    }

    return () => {
      this.subscribers.delete(callback);
      if (this.subscribers.size === 0) {
        this.stopListening();
      }
    };
  }

  stop(): Promise<void> {
    this.stopListening();
    this.subscribers.clear();
    return Promise.resolve();
  }

  private startListening(): void {
    const controller = new AbortController();
    this.listening = controller;
    this.listener = listenWithReconnect({
      name: SERVICE_NAME,
      channels: [CONTAINER_CHANNEL, DEPLOY_CHANNEL],
      connect: this.connect,
      onNotification: (channel, payload) => {
        if (channel === CONTAINER_CHANNEL) this.handleContainerChange(payload);
        else this.handleDeployChange(payload);
      },
      onListening: () => this.reload(controller),
      signal: controller.signal,
    });
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
    this.listener = null;
    this.seeded = false;
    this.lastReloadFailed = false;
    this.arrivedDuringReload = null;
    this.stackContainers.clear();
  }

  private async reload(controller: AbortController): Promise<void> {
    if (this.listening !== controller) return;
    this.lastReloadFailed = false;
    const arrived: Record<string, unknown>[] = [];
    this.arrivedDuringReload = arrived;
    let containers: DockerInventorySnapshotContainer[];
    try {
      containers = await this.loadSnapshot();
    } catch (err) {
      if (this.listening === controller) this.lastReloadFailed = true;
      throw err;
    } finally {
      if (this.arrivedDuringReload === arrived) this.arrivedDuringReload = null;
    }
    if (this.listening !== controller) return;

    const before = [...this.stackContainers.keys()];
    this.rebuildFromSnapshot(containers);
    for (const parsed of arrived) this.applyContainerChange(parsed);
    this.seeded = true;

    const entries = this.buildInitPayloadFromMemory();
    const now = new Date().toISOString();
    for (const sk of before) {
      if (this.stackContainers.has(sk)) continue;
      const [host, ...stackParts] = sk.split('/');
      entries.push({ host, stack: stackParts.join('/'), containers: [], updated_at: now });
    }
    this.broadcast({ type: 'status', entries });
    this.broadcast({ type: 'deploys_missed' });
  }

  private send(callback: StackBroadcastCallback, event: StackBroadcastEvent): void {
    try {
      callback(event);
    } catch (err) {
      console.error('[StackStatusBroadcastService] Subscriber callback failed:', err);
    }
  }

  private broadcast(event: StackBroadcastEvent): void {
    for (const cb of [...this.subscribers]) this.send(cb, event);
  }

  /** Build an init payload from the current in-memory stackContainers without touching the DB. */
  private buildInitPayloadFromMemory(): StackStatusEntry[] {
    const entries: StackStatusEntry[] = [];
    for (const [sk, byContainer] of this.stackContainers) {
      const containers = Array.from(byContainer.values());
      if (containers.length === 0) continue;
      const [host, ...stackParts] = sk.split('/');
      const stack = stackParts.join('/');
      entries.push(toStackEntry(host, stack, containers));
    }
    return entries;
  }

  /** Rebuild in-memory stackContainers from a fresh snapshot. */
  private rebuildFromSnapshot(containers: DockerInventorySnapshotContainer[]): void {
    this.stackContainers.clear();
    for (const c of containers) {
      if (c.composeProject === null) continue;
      const sk = stackKey(c.host, c.composeProject);
      let byContainer = this.stackContainers.get(sk);
      if (!byContainer) {
        byContainer = new Map();
        this.stackContainers.set(sk, byContainer);
      }
      byContainer.set(`${c.host}/${c.containerId}`, c);
    }
  }

  private broadcastStack(host: string, composeProject: string, eventAt: string): void {
    const sk = stackKey(host, composeProject);
    const byContainer = this.stackContainers.get(sk);
    const stackGroup = byContainer ? Array.from(byContainer.values()) : [];
    const entry: StackStatusEntry = stackGroup.length > 0
      ? toStackEntry(host, composeProject, stackGroup)
      : { host, stack: composeProject, containers: [], updated_at: eventAt };
    this.broadcast({ type: 'status', entries: [entry] });
  }

  private handleContainerChange(payload?: string): void {
    if (!payload) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      console.error('[StackStatusBroadcastService] Malformed docker_container_change payload, skipping:', payload);
      return;
    }

    try {
      const changed = this.applyContainerChange(parsed);
      this.arrivedDuringReload?.push(parsed);
      if (changed) this.broadcastStack(changed.host, changed.stack, changed.eventAt);
    } catch (err) {
      console.error('[StackStatusBroadcastService] Failed to process docker_container_change payload:', err);
    }
  }

  /** Returns the stack the change touched, or null for a container outside any stack. */
  private applyContainerChange(parsed: Record<string, unknown>): { host: string; stack: string; eventAt: string } | null {
    const eventType = parsed.event_type as string;
    const host = parsed.host as string;
    const containerId = parsed.container_id as string;
    const eventAt = new Date(parsed.at as string).toISOString();

    // Handle destroy BEFORE the null-compose guard: destroy events have labels: {}
    // which produces compose_project: null. We must scan stackContainers to find the entry.
    if (eventType === 'destroy') {
      const entityKey = `${host}/${containerId}`;
      for (const [sk, byContainer] of this.stackContainers) {
        if (!byContainer.has(entityKey)) continue;
        byContainer.delete(entityKey);
        if (byContainer.size === 0) this.stackContainers.delete(sk);
        const [stackHost, ...stackParts] = sk.split('/');
        return { host: stackHost, stack: stackParts.join('/'), eventAt };
      }
      return null;
    }

    const composeProject = (parsed.compose_project as string | null) ?? null;
    if (composeProject === null) return null;

    if (eventType === 'upsert') {
      const inv = notifyPayloadToInventory(parsed);
      const sk = stackKey(host, composeProject);
      let byContainer = this.stackContainers.get(sk);
      if (!byContainer) {
        byContainer = new Map();
        this.stackContainers.set(sk, byContainer);
      }
      const containerKey = `${inv.host}/${inv.containerId}`;
      const prev = byContainer.get(containerKey);
      // NOTIFY omits labels and mounts and nulls oversized ports (migration 026). Keep prev's for those, but honor a genuine [].
      byContainer.set(containerKey, {
        ...inv,
        labels: prev?.labels ?? {},
        ports: inv.ports ?? prev?.ports ?? [],
        mounts: prev?.mounts ?? [],
      });
    }

    return { host, stack: composeProject, eventAt };
  }

  private handleDeployChange(payload?: string): void {
    if (!payload) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      console.error('[StackStatusBroadcastService] Malformed deploy_change payload, skipping:', payload);
      return;
    }

    try {
      const stack = parsed.stack as string;
      const host = parsed.host as string;
      if (typeof stack !== 'string' || typeof host !== 'string') {
        throw new Error('Invalid deploy_change payload: missing stack or host');
      }
      const outcome = parseDeployChangeOutcome(parsed.outcome);
      const event: StackBroadcastEvent = {
        type: 'deploy_changed',
        stack,
        host,
        ...(outcome ? { outcome } : {}),
      };
      this.broadcast(event);
    } catch (err) {
      console.error('[StackStatusBroadcastService] Failed to process deploy_change payload:', err);
    }
  }
}

export const stackStatusBroadcastService = new StackStatusBroadcastService();
