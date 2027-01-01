import type { AgentClient } from '@/lib/clients/agent-client';
import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { RunningDeploys } from '@/lib/deploy/running-deploys';
import type { DeployRecord } from '@/lib/deploy/types';
import { DEPLOY_ALREADY_ENDED_MESSAGE, CANCEL_BLOCKED_MESSAGES, PUSH_ALREADY_STARTED_MESSAGE } from '@/lib/errors/agent-messages';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

export interface CancelDeployDeps {
  deployRepo: Pick<DeployRepository, 'getById' | 'cancelQueuedDeploy' | 'notifyStackChange'>;
  runningDeploys: RunningDeploys;
  agentFor: (host: string) => Promise<Pick<AgentClient, 'cancel'>>;
}

/** Returns once a waiting push is dropped or the agent is stopping the deploy. That deploy gets its new status when it has ended. */
export async function cancelDeploy(deployId: number, deps: CancelDeployDeps): Promise<void> {
  const deploy = await deps.deployRepo.getById(deployId);
  // A waiting push loses its record when its deploy starts, because the deploy gets a new one.
  if (!deploy) throw refusal(PUSH_ALREADY_STARTED_MESSAGE);
  if (deploy.status === 'cancelled') return;
  if (deploy.status !== 'queued') await cancelOnAgent(deploy, deps);
  else if (!(await deps.deployRepo.cancelQueuedDeploy(deployId))) {
    const now = await deps.deployRepo.getById(deployId);
    if (now?.status === 'cancelled') return;
    throw refusal(PUSH_ALREADY_STARTED_MESSAGE);
  }

  await deps.deployRepo.notifyStackChange(deploy.stack, deploy.host).catch((err: unknown) => {
    console.error(`Failed to notify stack change after cancelling deploy ${deployId}:`, err);
  });
}

async function cancelOnAgent({ id, host }: DeployRecord, { runningDeploys, agentFor }: CancelDeployDeps): Promise<void> {
  const runId = runningDeploys.get(id)?.runId;
  if (!runId) throw refusal(DEPLOY_ALREADY_ENDED_MESSAGE);

  const { outcome } = await (await agentFor(host)).cancel({ runId });
  if (outcome === 'ended') throw refusal(DEPLOY_ALREADY_ENDED_MESSAGE);
  if (outcome !== 'cancelling') throw refusal(CANCEL_BLOCKED_MESSAGES[outcome]);
  runningDeploys.markCancelling(id);
}

function refusal(message: string): TaggedServerError {
  return new TaggedServerError('cancel_refused', message);
}
