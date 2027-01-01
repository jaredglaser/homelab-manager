import type { Pool } from 'pg';
import { enforceAuthConfig } from '@/lib/config/auth-config';
import { loadDatabaseConfig } from '@/lib/config/database-config';
import { serverEnv } from '@/lib/config/env';
import { settingProblems } from '@/lib/config/setting-problems';
import { statsPollService } from '@/lib/database/subscription-service';
import { settingsBroadcastService, userSettingsBroadcastService } from '@/lib/settings/settings-broadcast-service';
import { stackStatusBroadcastService } from '@/lib/stacks/stack-status-broadcast-service';
import { imageUpdateBroadcastService } from '@/lib/stacks/image-update-broadcast-service';
import { databaseConnectionManager } from '@/lib/clients/database-client';
import { sessionWatch } from '@/lib/auth/session-watch';
import { onShutdown } from '@/lib/server-shutdown';
import { retry } from '@/lib/utils/backoff';
import type { ImageUpdateRefresher } from '@/lib/image-updates/update-refresher';
import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';

declare global {
  // Global, because the dev server loads this module again after each change to a server file.
  var backgroundServicesStarted: boolean | undefined;
}

let imageUpdateRefresher: ImageUpdateRefresher | null = null;

/** At the start the database may not answer yet, and during an update its tables are old until the worker has migrated them. */
function untilItWorks<T>(what: string, run: () => Promise<T>): Promise<T> {
  return retry(run, {
    maxAttempts: Infinity,
    isRetryable: () => true,
    baseMs: 2_000,
    capMs: 30_000,
    onRetry: (err, _attempt, delayMs) => {
      console.error(`[Server] ${what} failed, trying again in ${delayMs / 1000} seconds: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
}

async function openPool(): Promise<Pool> {
  const problems = settingProblems();
  if (problems.length > 0) throw new Error(problems.join(' '));
  const client = await databaseConnectionManager.getClient(loadDatabaseConfig());
  return client.getPool();
}

async function finishRemovals(repo: DeployRepository): Promise<void> {
  const { finishInterruptedRemovals } = await import('@/lib/deploy/startup-recovery');
  const { createStackRepoWriter } = await import('@/lib/deploy/stack-repo-writer');
  const { FileNotFoundError, readFileFromRepo } = await import('@/lib/git/repo');
  const { openStacksRepository } = await import('@/lib/git/stacks-repository');
  const { parseManifest } = await import('@/lib/git/manifest');
  const { MANIFEST } = await import('@/lib/stacks/stack-repo-layout');

  const manifestReader = {
    async listStackNames(): Promise<Set<string>> {
      try {
        const content = await readFileFromRepo(await openStacksRepository(), MANIFEST);
        return new Set(Object.keys(parseManifest(content).stacks));
      } catch (err) {
        // Any other failure must stop here: an empty answer marks interrupted removals as done.
        if (!(err instanceof FileNotFoundError)) throw err;
        return new Set();
      }
    },
  };

  await finishInterruptedRemovals(repo, manifestReader, createStackRepoWriter());
}

async function hashGitTokens(pool: Pool): Promise<void> {
  const { GitTokenRepository } = await import('@/lib/database/repositories/git-token-repository');
  const { backfillGitTokenHashes } = await import('@/lib/git/git-token-auth');
  const { loadMasterKeyring } = await import('@/lib/crypto/master-key');
  const { decryptValue } = await import('@/lib/crypto/encrypted-value');

  // loadMasterKeyring re-reads env and re-imports every key per call, so one
  // promise covers the whole backfill.
  let keyring: ReturnType<typeof loadMasterKeyring> | null = null;

  await backfillGitTokenHashes(new GitTokenRepository(pool), async (encryptedToken) => {
    keyring ??= loadMasterKeyring();
    return decryptValue(encryptedToken, await keyring);
  });
}

async function startImageUpdateRefresher(pool: Pool): Promise<void> {
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  const { ImageUpdateCheckRepository } = await import(
    '@/lib/database/repositories/image-update-check-repository'
  );
  const { ImageUpdateRefresher } = await import('@/lib/image-updates/update-refresher');
  const { loadImageUpdateRefresherConfig } = await import('@/lib/image-updates/refresher-config');

  const eventRepo = new DockerContainerEventRepository(pool);
  const loadContainers = async (): Promise<DockerContainerEventUpsertRow[]> => {
    const rows = await eventRepo.getCurrentSnapshot();
    return rows.filter((row): row is DockerContainerEventUpsertRow => row.eventType === 'upsert');
  };

  const refresher = new ImageUpdateRefresher({
    repo: new ImageUpdateCheckRepository(pool),
    loadContainers,
    intervalMs: loadImageUpdateRefresherConfig().intervalMs,
  });
  imageUpdateRefresher = refresher;
  await untilItWorks('Starting the image update checks', () => refresher.start());
}

async function resumeDeploys(repo: DeployRepository): Promise<void> {
  const { performStartupRecovery } = await import('@/lib/deploy/startup-recovery');
  const { resumeWaitingDeploys } = await import('@/lib/deploy/waiting-deploys');
  const { finishInterruptedPush } = await import('@/lib/git/stacks-repository');
  const { isStacksRepositoryMissing } = await import('@/lib/errors/server-fn-error-copy');

  // A push that was cut off has to be in the queue before the recovery, which holds back the pushes whose host may still be busy.
  await untilItWorks('Finishing an interrupted push', () => finishInterruptedPush().catch((err: unknown) => {
    if (!isStacksRepositoryMissing(err)) throw err;
  }));
  await untilItWorks('Deploy recovery', () => performStartupRecovery(repo));
  await resumeWaitingDeploys();
}

async function startDatabaseWork(): Promise<void> {
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { recoverInterruptedAgentUpdates, recoverInterruptedTlsEnrollments } = await import('@/data/hosts/handlers');

  const pool = await untilItWorks('The start of the background work', openPool);
  const deploys = new DeployRepository(pool);
  const hosts = new HostRepository(pool);
  const processStartedAt = new Date(performance.timeOrigin);

  await Promise.all([
    resumeDeploys(deploys),
    untilItWorks('Finishing interrupted stack removals', () => finishRemovals(deploys)),
    untilItWorks('Agent update recovery', () => recoverInterruptedAgentUpdates(hosts, processStartedAt)),
    untilItWorks('Certificate enrollment recovery', () => recoverInterruptedTlsEnrollments(hosts, processStartedAt)),
    untilItWorks('Git token hash backfill', () => hashGitTokens(pool)),
    startImageUpdateRefresher(pool),
  ]);
}

/** Idempotent. Runs when the process starts, called by `server/plugins/background-services.ts`. */
export function initServer(): void {
  // The build starts the server too, to render the empty page that the browser app starts from.
  if (globalThis.backgroundServicesStarted || serverEnv.TSS_PRERENDERING) return;

  // Validate before setting the flag so a misconfigured process keeps failing
  // on every init attempt instead of throwing once and then serving requests.
  enforceAuthConfig();

  globalThis.backgroundServicesStarted = true;

  onShutdown(async () => {
    imageUpdateRefresher?.stop();
    sessionWatch.stop();
    await statsPollService.stop();
    await settingsBroadcastService.stop();
    await userSettingsBroadcastService.stop();
    await stackStatusBroadcastService.stop();
    await imageUpdateBroadcastService.stop();
  });

  startDatabaseWork().catch((err: unknown) => {
    console.error('[Server] Background work could not start:', err);
  });

  console.info('[Server] Background services started');
}

if (typeof window === 'undefined') {
  initServer();
}
