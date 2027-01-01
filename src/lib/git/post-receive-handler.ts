import type { DeployRepository, InsertDeployParams, WaitingStack } from '@/lib/database/repositories/deploy-repository';
import type { DeployChangeOutcome } from '@/lib/deploy/types';
import { unknownHostMessage } from '@/lib/errors/agent-messages';
import { buildDeployRequests, type DeployRequest as ChangedStack } from '@/lib/git/post-receive';
import { readFileFromRepo } from '@/lib/git/repo';

type DeployRecords = Pick<DeployRepository, 'insertDeploy' | 'updateStatus' | 'notifyStackChange' | 'enqueueDeploy'>;

/**
 * Puts a deploy in the queue for every stack that a git push changed, and returns these stacks. A second run with the same
 * commits queues the same deploys again. Throws only when the database does not answer.
 */
export async function queueChangedStacks(
  repoPath: string,
  oldHead: string,
  newHead: string,
  deployRepo: DeployRecords,
): Promise<WaitingStack[]> {
  const queued: WaitingStack[] = [];
  for (const changed of await readChangedStacks(repoPath, oldHead, newHead)) {
    const { stack, host, commitSha, action, autoApproved } = changed;
    console.info(`[PostReceive] Deploy request: ${action} ${stack} on ${host} (auto=${autoApproved})`);

    const composeContent = await readComposeFile(repoPath, changed);
    if (composeContent === null) {
      await recordFailure(deployRepo, changed, `The compose file for ${stack} could not be read from the pushed commit. Check that ${changed.composePath} exists, then push again.`);
      continue;
    }

    const isManaged = await deployRepo.enqueueDeploy({
      stack, host, commitSha, composeContent, envContent: '', action: 'deploy', trigger: 'git_push', autoApproved,
    });
    if (!isManaged) {
      await recordFailure(deployRepo, changed, unknownHostMessage(host));
      continue;
    }
    await notify(deployRepo, changed);
    queued.push({ stack, host, autoApproved });
  }
  return queued;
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
