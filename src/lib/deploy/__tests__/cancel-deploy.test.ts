import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { AgentStackCancelResponse } from '@homelab-manager/agent/types';
import { cancelDeploy, type CancelDeployDeps } from '@/lib/deploy/cancel-deploy';
import { RunningDeploys } from '@/lib/deploy/running-deploys';
import type { DeployRecord, DeployStatus } from '@/lib/deploy/types';
import { DEPLOY_ALREADY_ENDED_MESSAGE, PUSH_ALREADY_STARTED_MESSAGE, CANCEL_BLOCKED_MESSAGES } from '@/lib/errors/agent-messages';

function record(status: DeployStatus): DeployRecord {
  return {
    id: 7, stack: 'plex', host: 'nas01', commitSha: 'abc', composeHash: '', envHash: '', status, trigger: 'git_push', action: 'deploy',
    forceRecreate: false, logs: null, createdAt: new Date(), startedAt: null, postSuccess: null,
  };
}

describe('cancelDeploy', () => {
  let found: DeployRecord | null;
  let stillWaiting: boolean;
  let outcome: AgentStackCancelResponse['outcome'];
  let runningDeploys: RunningDeploys;
  const cancel = mock(() => Promise.resolve({ outcome }));
  const notifyStackChange = mock(() => Promise.resolve());

  const deps = (): CancelDeployDeps => ({
    deployRepo: {
      getById: () => Promise.resolve(found),
      cancelQueuedDeploy: () => Promise.resolve(stillWaiting),
      notifyStackChange,
    },
    runningDeploys,
    agentFor: () => Promise.resolve({ cancel }),
  });

  const refusal = () => cancelDeploy(7, deps()).catch((err: unknown) => err);

  beforeEach(() => {
    found = record('in_progress');
    stillWaiting = true;
    outcome = 'cancelling';
    runningDeploys = new RunningDeploys();
    runningDeploys.follow(7, { event: 'start', data: { v: 1, runId: 'run-1', action: 'deploy', stack: 'plex' } });
    runningDeploys.follow(7, { event: 'cancel', data: { seq: 1, state: 'possible' } });
    cancel.mockClear();
    notifyStackChange.mockClear();
  });

  it('asks the agent to stop the run, and shows it as stopping from then on', async () => {
    await cancelDeploy(7, deps());
    expect(cancel).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(notifyStackChange).toHaveBeenCalledWith('plex', 'nas01');
    expect(runningDeploys.follow(7, { event: 'cancel', data: { seq: 2, state: 'replacing' } })).toBe(false);
    expect(runningDeploys.get(7)?.cancelState).toBe('cancelling');
  });

  it.each([
    ['starting', CANCEL_BLOCKED_MESSAGES.starting],
    ['must_finish', CANCEL_BLOCKED_MESSAGES.must_finish],
    ['ended', DEPLOY_ALREADY_ENDED_MESSAGE],
  ] as const)('says why when the agent answers %s', async (answer, message) => {
    outcome = answer;
    expect(await refusal()).toMatchObject({ code: 'cancel_refused', message });
    expect(runningDeploys.get(7)?.cancelState).toBe('possible');
  });

  it('says that a deploy has finished when it no longer runs', async () => {
    runningDeploys.end(7);
    expect(await refusal()).toMatchObject({ code: 'cancel_refused', message: DEPLOY_ALREADY_ENDED_MESSAGE });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('drops a waiting push without asking the agent', async () => {
    found = record('queued');
    await cancelDeploy(7, deps());
    expect(cancel).not.toHaveBeenCalled();
    expect(notifyStackChange).toHaveBeenCalledWith('plex', 'nas01');
  });

  it('counts a deploy that someone else cancelled as cancelled', async () => {
    found = record('cancelled');
    await cancelDeploy(7, deps());
    expect(cancel).not.toHaveBeenCalled();
  });

  it('counts a push that someone else cancels at the same moment as cancelled', async () => {
    const { deployRepo, ...rest } = deps();
    const getById = mock(() => Promise.resolve<DeployRecord | null>(record('cancelled'))).mockResolvedValueOnce(record('queued'));
    await cancelDeploy(7, { ...rest, deployRepo: { ...deployRepo, getById, cancelQueuedDeploy: () => Promise.resolve(false) } });
    expect(getById).toHaveBeenCalledTimes(2);
  });

  it.each(['its deploy is starting', 'its record is gone'])('says that a push no longer waits when %s', async (when) => {
    found = when === 'its record is gone' ? null : record('queued');
    stillWaiting = false;
    expect(await refusal()).toMatchObject({ code: 'cancel_refused', message: PUSH_ALREADY_STARTED_MESSAGE });
  });

  it('counts as cancelled when open pages cannot be told', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    notifyStackChange.mockRejectedValueOnce(new Error('database down'));
    await cancelDeploy(7, deps());
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });
});
