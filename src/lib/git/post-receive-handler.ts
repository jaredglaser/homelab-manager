import { isRefusedByDatabase, type DeployRepository, type InsertDeployParams, type WaitingStack } from '@/lib/database/repositories/deploy-repository';
import type { DeployChangeOutcome } from '@/lib/deploy/types';
import { buildDeployRequests, type DeployRequest as ChangedStack } from '@/lib/git/post-receive';
import { readFileFromRepo } from '@/lib/git/repo';

type DeployRecords = Pick<DeployRepository, 'insertDeploy' | 'updateStatus' | 'notifyStackChange' | 'enqueueDeploy'>;

/**
 * Puts a deploy in the queue for every stack that a git push changed, and returns these stacks. A second run with the same
 * commits queues the same deploys again. Throws only when the database cannot take anything at the moment. A stack that it
 * refuses is left out, because it would otherwise hold back every later change of the repository.
 */
export async function queueChangedStacks(
  repoPath: string,
  oldHead: string,
  newHead: string,
  deployRepo: DeployRecords,
): Promise<WaitingStack[]> {
  const queued: WaitingStack[] = [];
  for (const changed of await readChangedStacks(repoPath, oldHead, newHead)) {
    const { stack, host, action, autoApproved } = changed;
    console.info(`[PostReceive] Deploy request: ${action} ${stack} on ${host} (auto=${autoApproved})`);
    try {
      if (await queueStack(repoPath, changed, deployRepo)) queued.push({ stack, host, autoApproved });
    } catch (err) {
      if (!isRefusedByDatabase(err)) throw err;
      console.error(`[PostReceive] The database refused the deploy of ${stack} on ${host}, so it is not deployed:`, err);
    }
  }
  return queued;
}

async function queueStack(repoPath: string, changed: ChangedStack, deployRepo: DeployRecords): Promise<boolean> {
  const { stack, host, commitSha, composePath, autoApproved } = changed;
  const composeContent = await readComposeFile(repoPath, changed);
  if (composeContent === null) {
    await recordFailure(deployRepo, changed, `The compose file for ${stack} could not be read from the pushed commit. Check that ${composePath} exists, then push again.`);
    return false;
  }
  // A file in UTF-16 is full of these characters, and PostgreSQL cannot store them.
  if (composeContent.includes('\0')) {
    await recordFailure(deployRepo, changed, `The compose file for ${stack} is not a UTF-8 text file. Save ${composePath} as UTF-8, then push again.`);
    return false;
  }

  const isManaged = await deployRepo.enqueueDeploy({
    stack, host, commitSha, composeContent, envContent: '', action: 'deploy', trigger: 'git_push', autoApproved,
  });
  if (!isManaged) {
    // The Deploys history belongs to a host on the Hosts page, so there is no place for an entry.
    console.error(`[PostReceive] ${stack} is not deployed: there is no host "${host}" on the Hosts page`);
    return false;
  }
  await notify(deployRepo, changed);
  return true;
}

async function readChangedStacks(repoPath: string, oldHead: string, newHead: string): Promise<ChangedStack[]> {
  try {
    return await buildDeployRequests(repoPath, oldHead, newHead);
  } catch (err) {
    console.error(`[PostReceive] The changed stacks of ${oldHead}..${newHead} cannot be read, so nothing is deployed:`, err);
    return [];
  }
}

async function readComposeFile(repoPath: string, { stack, composePath, commitSha }: ChangedStack): Promise<string | null> {
  try {
    return await readFileFromRepo(repoPath, composePath, commitSha);
  } catch (err) {
    console.error(`[PostReceive] Failed to read compose file for stack "${stack}" at ${commitSha}:`, err);
    return null;
  }
}

async function recordFailure(deployRepo: DeployRecords, { stack, host, commitSha, action }: ChangedStack, message: string): Promise<void> {
  const failed: InsertDeployParams = { stack, host, commitSha, composeHash: '', envHash: '', status: 'failed', trigger: 'git_push', action };
  const deployId = await deployRepo.insertDeploy(failed);
  await deployRepo.updateStatus(deployId, 'failed', message);
  await notify(deployRepo, failed, { deployId, status: 'failed', action, trigger: 'git_push', message });
}

/** Open pages load the history again on this message. */
async function notify(deployRepo: DeployRecords, { stack, host }: { stack: string; host: string }, outcome?: DeployChangeOutcome): Promise<void> {
  await deployRepo.notifyStackChange(stack, host, outcome).catch((err: unknown) => {
    console.error(`[PostReceive] Failed to notify stack change for stack "${stack}":`, err);
  });
}
