import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { StackRepoWriter } from '@/lib/deploy/pipeline';
import { retry } from '@/lib/utils/backoff';

export type StartupRecoveryRepo = Pick<
  DeployRepository,
  'recoverStuckDeploys' | 'notifyStackChange' | 'findSucceededPostSuccessDeploys' | 'clearPostSuccess'
>;

/**
 * Narrow view of the manifest required by the orphaned-sweep. Kept separate
 * from the git module so tests don't pull in isomorphic-git.
 */
export interface ManifestReader {
  listStackNames(): Promise<Set<string>>;
}

export interface StartupRecoveryOptions {
  /** Aborts the retry loop during graceful shutdown. */
  signal?: AbortSignal;
  /** Optional: enables the orphaned manifest-delete sweep. */
  manifestReader?: ManifestReader;
  /** Optional: writer used by the orphaned sweep to remove manifest entries. */
  stackRepoWriter?: Pick<StackRepoWriter, 'removeStackFromManifest'>;
}

export const STARTUP_RECOVERY_MESSAGE =
  'Deploy interrupted: server restarted while this deploy was in progress. The actual outcome on the host is unknown. Please verify stack status and re-trigger if needed.';

/**
 * Fails the deploys that the previous process left running, then finishes the stack removals it left open.
 * Retries until the database answers, because a row that stays in progress blocks every later deploy of its stack.
 */
export async function performStartupRecovery(
  repo: StartupRecoveryRepo,
  options: StartupRecoveryOptions = {},
): Promise<void> {
  try {
    const recovered = await retry(
      () => repo.recoverStuckDeploys(STARTUP_RECOVERY_MESSAGE, process.uptime()),
      {
        maxAttempts: Infinity,
        isRetryable: () => true,
        baseMs: 2_000,
        capMs: 60_000,
        signal: options.signal,
        onRetry: (err, attempt, delayMs) => {
          console.error(`[Server] Deploy recovery failed (attempt ${attempt}), retrying in ${delayMs}ms:`, err);
        },
      },
    );

    if (recovered.length > 0) {
      console.info(`[Server] Recovered ${recovered.length} stuck deploy(s) on startup`);
      for (const r of recovered) {
        try {
          await repo.notifyStackChange(r.stack, r.host, {
            deployId: r.id,
            status: 'failed',
            action: r.action,
            trigger: r.trigger,
            message: STARTUP_RECOVERY_MESSAGE,
          });
        } catch (err) {
          console.error(`[Server] Failed to notify stack change for ${r.stack}/${r.host}:`, err);
        }
      }
    }
  } catch (err) {
    console.error('[Server] Deploy recovery stopped:', err);
    return;
  }

  if (options.manifestReader && options.stackRepoWriter) {
    try {
      await sweepOrphanedManifestDeletes(repo, options.manifestReader, options.stackRepoWriter);
    } catch (err) {
      console.error('[Server] Orphaned manifest-delete sweep failed:', err);
    }
  }
}

/**
 * Finds rows where teardown succeeded with postSuccess='removeFromManifest'
 * but the stack is still in the manifest (process crashed between the
 * agent ACK and the manifest delete). Runs the manifest delete for each.
 * A finished row is cleared, also when its stack is already gone or was deployed again
 * since, so a later stack with the same name is not removed.
 */
async function sweepOrphanedManifestDeletes(
  repo: StartupRecoveryRepo,
  manifestReader: ManifestReader,
  stackRepoWriter: Pick<StackRepoWriter, 'removeStackFromManifest'>,
): Promise<void> {
  const orphaned = await repo.findSucceededPostSuccessDeploys('removeFromManifest');
  if (orphaned.length === 0) return;

  let manifestStacks: Set<string>;
  try {
    manifestStacks = await manifestReader.listStackNames();
  } catch (err) {
    console.error('[Server] Failed to read manifest during orphaned-sweep, aborting sweep:', err);
    return;
  }

  let removed = 0;
  for (const row of orphaned) {
    try {
      if (manifestStacks.has(row.stack) && !row.deployedSince) {
        await stackRepoWriter.removeStackFromManifest(row.stack);
        manifestStacks.delete(row.stack);
        removed += 1;
      }
      await repo.clearPostSuccess(row.id);
    } catch (err) {
      console.error(
        `[Server] Orphaned manifest-delete failed for stack "${row.stack}":`,
        err,
      );
    }
  }

  if (removed > 0) {
    console.info(`[Server] Orphaned sweep removed ${removed} stack(s) from manifest`);
  }
}
