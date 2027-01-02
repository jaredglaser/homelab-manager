import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { StackRepoWriter } from '@/lib/deploy/pipeline';

export type StartupRecoveryRepo = Pick<DeployRepository, 'recoverStuckDeploys' | 'notifyStackChange'>;
export type StackRemovalRepo = Pick<DeployRepository, 'findSucceededPostSuccessDeploys' | 'clearPostSuccess'>;

/**
 * Narrow view of the manifest required by finishInterruptedRemovals. Kept separate
 * from the git module so tests don't pull in isomorphic-git.
 */
export interface ManifestReader {
  listStackNames(): Promise<Set<string>>;
}

export const STARTUP_RECOVERY_MESSAGE =
  'Deploy interrupted: server restarted while this deploy was in progress. The actual outcome on the host is unknown. Please verify stack status and re-trigger if needed.';

/** Rejects only when the interrupted deploys could not be read, so that the caller can run it again. */
export async function performStartupRecovery(repo: StartupRecoveryRepo): Promise<void> {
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
}

/**
 * Finds rows where teardown succeeded with postSuccess='removeFromManifest'
 * but the stack is still in the manifest (process crashed between the
 * agent ACK and the manifest delete). Runs the manifest delete for each.
 * A finished row is cleared, also when its stack is already gone or was deployed again
 * since, so a later stack with the same name is not removed.
 * Rejects when a removal is left over, so that the caller can run it again.
 */
export async function finishInterruptedRemovals(
  repo: StackRemovalRepo,
  manifestReader: ManifestReader,
  stackRepoWriter: Pick<StackRepoWriter, 'removeStackFromManifest'>,
): Promise<void> {
  const orphaned = await repo.findSucceededPostSuccessDeploys('removeFromManifest');
  if (orphaned.length === 0) return;

  const manifestStacks = await manifestReader.listStackNames();
  const failures: string[] = [];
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
      failures.push(`${row.stack}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (removed > 0) {
    console.info(`[Server] Orphaned sweep removed ${removed} stack(s) from manifest`);
  }
  if (failures.length > 0) throw new Error(failures.join(', '));
}
