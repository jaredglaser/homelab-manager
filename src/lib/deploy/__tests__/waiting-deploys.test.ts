import { afterEach, beforeEach, expect, mock, spyOn, test, type Mock } from 'bun:test';
import type { WaitingStack } from '@/lib/database/repositories/deploy-repository';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';

const steps: string[] = [];
const started = mock<(stacks: WaitingStack[]) => Promise<void>>(() => Promise.resolve());
const connect = mock(() => Promise.resolve({
  pipeline: { startWaiting: started, resumeWaiting: () => Promise.resolve(void steps.push('resume')) },
}));
await mock.module('@/lib/deploy/pipeline-factory', () => ({ createDeployPipeline: connect }));
await mock.module('@/lib/git/stacks-repository', () => ({ finishInterruptedPush: () => Promise.resolve(void steps.push('finish the push')) }));
const { resumeWaitingDeploys, startWaitingDeploys } = await import('../waiting-deploys');

let timers: TimerMock;
let logged: Mock<typeof console.error>;

beforeEach(() => {
  timers = mockSetTimeout({ fireImmediately: true });
  logged = spyOn(console, 'error').mockImplementation(() => undefined);
  steps.length = 0;
  connect.mockClear();
});
afterEach(() => {
  timers.restore();
  logged.mockRestore();
});

test('starts the deploys of a push', async () => {
  const waiting: WaitingStack[] = [{ stack: 'plex', host: 'alpha', autoApproved: true }];
  const call = Promise.withResolvers<WaitingStack[]>();
  started.mockImplementationOnce((stacks) => Promise.resolve(call.resolve(stacks)));
  startWaitingDeploys(waiting);
  expect(await call.promise).toEqual(waiting);
});

test('connects to nothing for a push that changed no stack', () => {
  startWaitingDeploys([]);
  expect(connect).not.toHaveBeenCalled();
});

test('finishes a push that was cut off before it starts what waits, and keeps trying until the database answers', async () => {
  connect.mockRejectedValueOnce(new Error('connection lost')).mockRejectedValueOnce(new Error('connection lost'));
  await resumeWaitingDeploys();
  expect(steps).toEqual(['finish the push', 'resume']);
  expect(logged).toHaveBeenCalledTimes(2);
});
