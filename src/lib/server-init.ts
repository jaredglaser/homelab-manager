import { enforceAuthConfig } from '@/lib/config/auth-config';
import { statsPollService } from '@/lib/database/subscription-service';
import { settingsBroadcastService, userSettingsBroadcastService } from '@/lib/settings/settings-broadcast-service';
import { stackStatusBroadcastService } from '@/lib/stacks/stack-status-broadcast-service';
import { imageUpdateBroadcastService } from '@/lib/stacks/image-update-broadcast-service';
import { databaseConnectionManager } from '@/lib/clients/database-client';
import { sessionWatch } from '@/lib/auth/session-watch';
import { DeployWatchdog } from '@/lib/deploy/deploy-watchdog';
import { retry } from '@/lib/utils/backoff';
import type { ImageUpdateRefresher } from '@/lib/image-updates/update-refresher';
import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';

let initialized = false;
const deployWatchdog = new DeployWatchdog();
let imageUpdateRefresher: ImageUpdateRefresher | null = null;

async function startDeployRecovery(): Promise<void> {
  const { databaseConnectionManager: dbm } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { performStartupRecovery } = await import('@/lib/deploy/startup-recovery');
  const { createStackRepoWriter } = await import('@/lib/deploy/stack-repo-writer');
  const { FileNotFoundError, readFileFromRepo } = await import('@/lib/git/repo');
  const { openStacksRepository } = await import('@/lib/git/stacks-repository');
  const { parseManifest } = await import('@/lib/git/manifest');
  const { MANIFEST } = await import('@/lib/stacks/stack-repo-layout');

  const dbClient = await dbm.getClient(loadDatabaseConfig());
  const repo = new DeployRepository(dbClient.getPool());

  const manifestReader = {
    async listStackNames(): Promise<Set<string>> {
      try {
        const content = await readFileFromRepo(await openStacksRepository(), MANIFEST);
        return new Set(Object.keys(parseManifest(content).stacks));
      } catch (err) {
        // Any other failure must stop the sweep: an empty answer marks interrupted removals as done.
        if (!(err instanceof FileNotFoundError)) throw err;
        return new Set();
      }
    },
  };

  await performStartupRecovery(repo, deployWatchdog, {
    manifestReader,
    stackRepoWriter: createStackRepoWriter(),
  });
}

async function startHostRunRecovery(): Promise<void> {
  const { databaseConnectionManager: dbm } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { recoverInterruptedAgentUpdates, recoverInterruptedTlsEnrollments } = await import('@/data/hosts/handlers');

  const dbClient = await dbm.getClient(loadDatabaseConfig());
  const repo = new HostRepository(dbClient.getPool());
  const processStartedAt = new Date(performance.timeOrigin);
  const logFailure = (what: string) => (err: unknown) => console.error(`[Server] ${what} recovery failed:`, err);
  await Promise.all([
    recoverInterruptedAgentUpdates(repo, processStartedAt).catch(logFailure('Agent update')),
    recoverInterruptedTlsEnrollments(repo, processStartedAt).catch(logFailure('Certificate enrollment')),
  ]);
}

async function startGitTokenHashBackfill(): Promise<void> {
  const { databaseConnectionManager: dbm } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { GitTokenRepository } = await import('@/lib/database/repositories/git-token-repository');
  const { backfillGitTokenHashes } = await import('@/lib/git/git-token-auth');
  const { loadMasterKeyring } = await import('@/lib/crypto/master-key');
  const { decryptValue } = await import('@/lib/crypto/encrypted-value');

  const dbClient = await dbm.getClient(loadDatabaseConfig());
  const repo = new GitTokenRepository(dbClient.getPool());

  // loadMasterKeyring re-reads env and re-imports every key per call, so one
  // promise covers the whole backfill.
  let keyring: ReturnType<typeof loadMasterKeyring> | null = null;

  await backfillGitTokenHashes(repo, async (encryptedToken) => {
    keyring ??= loadMasterKeyring();
    return decryptValue(encryptedToken, await keyring);
  });
}

async function startImageUpdateRefresher(): Promise<void> {
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  const { ImageUpdateCheckRepository } = await import(
    '@/lib/database/repositories/image-update-check-repository'
  );
  const { ImageUpdateRefresher } = await import('@/lib/image-updates/update-refresher');
  const { loadImageUpdateRefresherConfig } = await import('@/lib/image-updates/refresher-config');

  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  const pool = dbClient.getPool();
  const eventRepo = new DockerContainerEventRepository(pool);
  const checkRepo = new ImageUpdateCheckRepository(pool);
  const loadContainers = async (): Promise<DockerContainerEventUpsertRow[]> => {
    const rows = await eventRepo.getCurrentSnapshot();
    return rows.filter((row): row is DockerContainerEventUpsertRow => row.eventType === 'upsert');
  };

  const refresher = await retry(
    async () => {
      const r = new ImageUpdateRefresher({
        repo: checkRepo,
        loadContainers,
        intervalMs: loadImageUpdateRefresherConfig().intervalMs,
      });
      await r.start();
      return r;
    },
    {
      maxAttempts: Infinity,
      isRetryable: () => true,
      baseMs: 2_000,
      capMs: 60_000,
      onRetry: (err, attempt, delayMs) => {
        console.error(`[Server] Image update refresher startup failed (attempt ${attempt}), retrying in ${delayMs}ms:`, err);
      },
    },
  );
  imageUpdateRefresher = refresher;
}

/**
 * Idempotent. Registers SIGTERM/SIGINT shutdown handlers and kicks off deploy
 * recovery, agent update recovery, and the git token hash backfill.
 */
export function initServer(): void {
  if (initialized) return;

  // Validate before setting the flag so a misconfigured process keeps failing
  // on every init attempt instead of throwing once and then serving requests.
  enforceAuthConfig();

  initialized = true;

  const shutdown = async () => {
    console.info('[Server] Shutdown signal received, cleaning up...');

    try {
      deployWatchdog.stop();
      imageUpdateRefresher?.stop();
      sessionWatch.stop();
      await statsPollService.stop();
      await settingsBroadcastService.stop();
      await userSettingsBroadcastService.stop();
      await stackStatusBroadcastService.stop();
      await imageUpdateBroadcastService.stop();
      await databaseConnectionManager.closeAll();

      console.info('[Server] Cleanup complete');
      process.exit(0);
    } catch (err) {
      console.error('[Server] Error during cleanup:', err);
      process.exit(1);
    }
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  startDeployRecovery().catch((err) => {
    console.error('[Server] Deploy recovery / watchdog startup failed:', err);
  });

  startHostRunRecovery().catch((err) => {
    console.error('[Server] Host run recovery could not start:', err);
  });

  startGitTokenHashBackfill().catch((err) => {
    console.error('[Server] Git token hash backfill failed:', err);
  });

  startImageUpdateRefresher().catch((err) => {
    console.error('[Server] Image update refresher startup failed:', err);
  });

  console.info('[Server] Shutdown handlers registered');
}

if (typeof window === 'undefined') {
  initServer();
}
