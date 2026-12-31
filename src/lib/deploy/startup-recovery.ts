import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { StackRepoWriter } from '@/lib/deploy/pipeline';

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

export const STARTUP_RECOVERY_MESSAGE =
  'Deploy interrupted: server restarted while this deploy was in progress. The actual outcome on the host is unknown. Please verify stack status and re-trigger if needed.';

/** Rejects only when the interrupted deploys could not be read, so that the caller can run it again. */
export async function performStartupRecovery(
  repo: StartupRecoveryRepo,
  manifestReader: ManifestReader,
  stackRepoWriter: StackRepoWriter,
): Promise<void> {
  const recovered = await repo.recoverStuckDeploys(STARTUP_RECOVERY_MESSAGE, process.uptime());

  if (recovered.length > 0) console.info(`[Server] Recovered ${recovered.length} stuck deploy(s) on startup`);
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

  try {
    await sweepOrphanedManifestDeletes(repo, manifestReader, stackRepoWriter);
  } catch (err) {
    console.error('[Server] Orphaned manifest-delete sweep failed:', err);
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
  stackRepoWriter: StackRepoWriter,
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
