import { databaseConnectionManager } from '@/lib/clients/database-client';
import { loadDatabaseConfig } from '@/lib/config/database-config';
import { loadWorkerConfig } from '@/lib/config/worker-config';
import { SETTINGS_KEYS } from '@/lib/constants/settings-keys';
import { runMigrations } from '@/lib/database/migrate';
import { timeLimitedPool } from '@/lib/database/query-time-limit';
import { SettingsRepository } from '@/lib/database/repositories/settings-repository';
import { HostRepository } from '@/lib/database/repositories/host-repository';
import { ProxmoxStateRepository } from '@/lib/database/repositories/proxmox-state-repository';
import type { BaseCollector } from './collectors/base-collector';
import { ProxmoxCollector } from './collectors/proxmox-collector';
import { migrateThenClearOrphanStates } from './collector-factory';
import { startProxmoxCollection } from './proxmox-connection-manager';
import { HostCollectorManager, defaultHostCollectorFactory } from './host-collector-manager';
import { HostsListener } from './hosts-listener';
import { startZfsNodeCollection } from './zfs-node-wiring';
import { AgentInventorySweeper } from './agent-inventory-sweeper';
import { AGENT_INVENTORY_NOTIFY_CHANNEL } from '@/lib/hosts/agent-inventory';
import { resolveCollectionInterval } from './resolve-collection-interval';
import { SettingsListener } from './settings-listener';
import { untilDatabaseAnswers } from './until-database-answers';

/** Docker kills a container that has not stopped after 10 seconds. */
const SHUTDOWN_LIMIT_MS = 8_000;

function handleSettingChange(
  getCollectors: () => BaseCollector[],
  key: string,
  value: string | null,
  setProxmoxPollInterval: (ms: number) => void,
): void {
  const collectors = getCollectors();
  if (key === SETTINGS_KEYS.developer.dockerDebugLogging) {
    const enabled = value === 'true';
    for (const c of collectors) c.dockerDebugLogging = enabled;
  } else if (key === SETTINGS_KEYS.developer.dbFlushDebugLogging) {
    const enabled = value === 'true';
    for (const c of collectors) c.dbFlushDebugLogging = enabled;
  } else if (key === SETTINGS_KEYS.proxmox.updateInterval) {
    const parsed = value ? parseInt(value, 10) : 10_000;
    const interval = (parsed === 1000 || parsed === 10000) ? parsed : 10_000;
    setProxmoxPollInterval(interval);
    for (const c of collectors) {
      if (c instanceof ProxmoxCollector) {
        c.pollInterval = interval;
      }
    }
  }
}

/**
 * Start and run the background worker that coordinates collectors, database migrations, settings updates, and graceful shutdown.
 *
 * Loads configuration and database connection, runs migrations, resolves collection and Proxmox poll intervals, creates and runs enabled collectors, and listens for settings changes (developer/dockerDebugLogging, developer/dbFlushDebugLogging, proxmox/updateInterval) to adjust collector behavior at runtime. Handles SIGTERM/SIGINT to abort collectors and performs orderly cleanup of connections; on unrecoverable errors the process exits with a non-zero code.
 */
async function main() {
  console.info('[Worker] Starting homelab-manager background collector');

  try {
    // Shared AbortController - SIGTERM aborts all collectors instantly
    const shutdownController = new AbortController();

    let started = false;
    const shutdown = () => {
      if (!started) {
        // PostgreSQL rolls back a migration that is cut off here, and the next start applies it.
        console.info('[Worker] Shutdown signal received during the start, exiting');
        process.exit(0);
      }
      console.info('[Worker] Shutdown signal received, aborting collectors...');
      shutdownController.abort(new DOMException('Shutdown', 'AbortError'));
      // A last write to a database that does not answer can take longer than Docker waits.
      setTimeout(() => {
        console.error(`[Worker] Not finished after ${SHUTDOWN_LIMIT_MS / 1000} seconds, exiting anyway`);
        process.exit(1);
      }, SHUTDOWN_LIMIT_MS).unref();
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    const dbConfig = loadDatabaseConfig();
    const workerConfig = loadWorkerConfig();

    console.info('[Worker] Configuration loaded:', {
      database: `${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`,
      docker: workerConfig.docker.enabled,
      collectionInterval: `${workerConfig.collection.interval}ms`,
    });

    console.info('[Worker] Connecting to PostgreSQL...');
    const db = await untilDatabaseAnswers(() => databaseConnectionManager.getClient(dbConfig));
    // A read that hangs would hold up every later reconcile.
    const pool = timeLimitedPool(db.getPool());
    const proxmoxStateStore = new ProxmoxStateRepository(pool);

    console.info('[Worker] Running database migrations...');
    await untilDatabaseAnswers(() => migrateThenClearOrphanStates({ db, stateStore: proxmoxStateStore, runMigrations }));

    // Auto-seed localhost agent in dev mode (gated by DEV_AGENT_TOKEN env var)
    const { seedDevAgent } = await import('./dev-seed');
    await untilDatabaseAnswers(() => seedDevAgent(db));

    // Override collection interval from database if configured
    const settingsRepo = new SettingsRepository(pool);
    const resolvedInterval = await untilDatabaseAnswers(() => resolveCollectionInterval(settingsRepo, workerConfig.collection.interval));
    if (resolvedInterval !== workerConfig.collection.interval) {
      workerConfig.collection.interval = resolvedInterval;
      console.info(`[Worker] Using update interval from database: ${resolvedInterval}ms`);
    } else {
      console.info(`[Worker] Using update interval from config: ${workerConfig.collection.interval}ms`);
    }

    // Resolve Proxmox poll interval from DB settings (default 10s)
    let proxmoxPollIntervalMs = 10_000;
    try {
      const raw = await untilDatabaseAnswers(() => settingsRepo.get(SETTINGS_KEYS.proxmox.updateInterval));
      const parsed = raw ? parseInt(raw, 10) : 10_000;
      if (parsed === 1000 || parsed === 10000) proxmoxPollIntervalMs = parsed;
    } catch (err) {
      console.error('[Worker] Failed to read Proxmox poll interval from settings, using default:', err instanceof Error ? err.message : err);
    }

    // Use AsyncDisposableStack for automatic cleanup of optional collectors
    {
      await using stack = new AsyncDisposableStack();

      const hostRepo = new HostRepository(pool);

      const { AgentKeypairsRepository } = await import('@/lib/database/repositories/agent-keypairs-repository');
      const { loadMasterKeyring } = await import('@/lib/crypto/master-key');
      const { signAgentJwt } = await import('@/lib/crypto/agent-jwt');
      const keyring = await loadMasterKeyring();
      const keypairs = new AgentKeypairsRepository(pool, keyring);

      const proxmox = await startProxmoxCollection(
        db, workerConfig, keyring, proxmoxStateStore, () => proxmoxPollIntervalMs, shutdownController.signal, stack,
      );
      const { AgentTlsCertificatesRepository } = await import('@/lib/database/repositories/agent-tls-certificates-repository');
      const tlsCerts = new AgentTlsCertificatesRepository(pool);
      const getCaCert = (hostname: string) => tlsCerts.getCertForHost(hostname);
      const getSigner = async (hostname: string): Promise<(() => Promise<string>) | null> => {
        const privateKey = await keypairs.getPrivateKeyForHost(hostname);
        if (!privateKey) return null;
        return () => signAgentJwt(privateKey, hostname);
      };

      // Manager owns the per-host collector lifecycle. Reconciles on every
      // managed_hosts NOTIFY so adding/removing hosts in the UI takes effect
      // without restarting the worker.
      const hostManager = stack.use(
        new HostCollectorManager(
          workerConfig,
          shutdownController.signal,
          () => hostRepo.findAll(),
          getSigner,
          getCaCert,
          defaultHostCollectorFactory(db, workerConfig),
        ),
      );

      // Start LISTEN before the initial reconcile. If we reconciled first,
      // a NOTIFY arriving in the gap between findAll() and listener.start()
      // would be dropped. With LISTEN active first, any NOTIFY during the
      // initial reconcile triggers a follow-up reconcile that serialises
      // through the manager's promise chain.
      const hostsListener = stack.use(
        new HostsListener(
          () => hostManager.reconcile(),
          shutdownController.signal,
        ),
      );
      await hostsListener.startAndReconcile();

      const zfsNodes = await startZfsNodeCollection(db, keyring, shutdownController.signal, stack);

      // Worker stays alive even with zero collectors initially: a host added
      // through the wizard later will spin up its collectors via the listener.
      const initialRunners = [...proxmox.runners(), ...hostManager.runners(), ...zfsNodes.runners()];
      const initialCollectors = [...proxmox.collectors(), ...hostManager.collectors(), ...zfsNodes.collectors()];
      const zfsNodeCount = zfsNodes.nodeNames().length;
      if (initialRunners.length === 0 && initialCollectors.length === 0 && hostManager.hostNames().length === 0 && zfsNodeCount === 0) {
        console.info('[Worker] No collectors active yet; waiting for managed hosts or ZFS nodes to be added');
      } else {
        console.info(`[Worker] ${initialRunners.length} collector(s) started, ${hostManager.hostNames().length} managed host(s) online, ${zfsNodeCount} ZFS node(s)`);
      }

      // Listen for debug logging + proxmox interval setting changes. Pulls
      // the current collector set on each event so dynamically added host
      // collectors also pick up new settings.
      const settingsListener = stack.use(
        new SettingsListener(
          settingsRepo,
          [
            SETTINGS_KEYS.developer.dockerDebugLogging,
            SETTINGS_KEYS.developer.dbFlushDebugLogging,
            SETTINGS_KEYS.proxmox.updateInterval,
          ],
          (key, value) => handleSettingChange(
            () => [...proxmox.collectors(), ...hostManager.collectors(), ...zfsNodes.collectors()],
            key,
            value,
            (ms) => { proxmoxPollIntervalMs = ms; },
          ),
          shutdownController.signal,
        )
      );
      await settingsListener.start();
      started = true;

      // Worker-owned agent inventory sweep: probes every host once per tick
      // regardless of how many clients are subscribed to /api/agent-inventory,
      // persists the results, then NOTIFies the server to push a snapshot.
      const { createCheckHealth, handleSweepAgentInventory } = await import('@/data/hosts/handlers');
      const { resolveAgentImageRelease } = await import('@/lib/hosts/agent-image-digest');
      const sweeper = stack.use(
        new AgentInventorySweeper(
          {
            sweep: () =>
              handleSweepAgentInventory({
                repo: hostRepo,
                resolveAgentImageRelease,
                checkHealth: createCheckHealth(getCaCert, getSigner),
              }),
            notifySweep: async (at) => {
              await pool.query('SELECT pg_notify($1, $2)', [
                AGENT_INVENTORY_NOTIFY_CHANNEL,
                JSON.stringify({ at: at.toISOString() }),
              ]);
            },
          },
          shutdownController,
        ),
      );
      const sweeperRunner = sweeper.run().catch((err) => {
        console.error('[Worker] Agent inventory sweeper crashed:', err);
      });

      // Block here until shutdown is signalled, then drain everything that's
      // running at the time. Drainage is a snapshot: anything spawned later
      // is bound to the same global signal and will resolve on its own.
      await new Promise<void>((resolve) => {
        if (shutdownController.signal.aborted) {
          resolve();
          return;
        }
        shutdownController.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      await Promise.allSettled([...proxmox.runners(), ...hostManager.runners(), ...zfsNodes.runners(), sweeperRunner]);
    }
    // AsyncDisposableStack disposes here - cleans up

    console.info('[Worker] Closing connections...');
    await databaseConnectionManager.closeAll();

    console.info('[Worker] Shutdown complete');
    // Connections to a database machine that lost power never finish closing, and would keep the process alive.
    process.exit(0);
  } catch (err) {
    console.error('[Worker] Fatal error:', err);
    process.exit(1);
  }
}

// Handle uncaught errors
process.on('uncaughtException', (err) => {
  console.error('[Worker] Uncaught exception:', err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('[Worker] Unhandled rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

main();
