import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { PendingSignOuts } from '@/lib/auth/pending-sign-outs';

describe('PendingSignOuts', () => {
  let deleteSessions: Mock<(ids: string[]) => Promise<void>>;
  let pending: PendingSignOuts;
  let info: Mock<typeof console.info>;
  let error: Mock<typeof console.error>;
  let deleted: Promise<unknown>;
  let setTimeoutSpy: Mock<typeof setTimeout>;

  beforeEach(() => {
    info = spyOn(console, 'info');
    error = spyOn(console, 'error').mockImplementation(() => undefined);
    deleted = new Promise((resolve) => { info.mockImplementation(resolve); });
    setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => { queueMicrotask(run); }) as never);
    deleteSessions = mock(() => Promise.resolve());
    pending = new PendingSignOuts({ deleteSessions });
  });

  afterEach(() => {
    info.mockRestore();
    error.mockRestore();
    setTimeoutSpy.mockRestore();
  });

  it('tries again after a failure, waiting longer each time, until the sessions are deleted', async () => {
    deleteSessions.mockImplementationOnce(() => Promise.reject(new Error('database is down')));
    deleteSessions.mockImplementationOnce(() => Promise.reject(new Error('database is down')));
    pending.add('a');
    pending.add('b');
    await deleted;
    expect(deleteSessions.mock.calls).toEqual([[['a', 'b']], [['a', 'b']], [['a', 'b']]]);
    expect(setTimeoutSpy.mock.calls.map(([, delay]) => delay)).toEqual([1000, 2000, 4000]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('starts again for a sign-out that fails after the earlier ones were deleted', async () => {
    pending.add('a');
    await deleted;
    deleted = new Promise((resolve) => { info.mockImplementation(resolve); });
    pending.add('b');
    await deleted;
    expect(deleteSessions.mock.calls).toEqual([[['a']], [['b']]]);
  });
});
