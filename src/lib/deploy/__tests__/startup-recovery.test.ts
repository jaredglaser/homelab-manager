import { describe, it, expect, mock, spyOn, beforeEach, afterEach, type Mock } from 'bun:test';
import {
  performStartupRecovery,
  type StartupRecoveryRepo,
  type WatchdogController,
} from '../startup-recovery';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';

function createRepo(overrides: Partial<StartupRecoveryRepo> = {}): StartupRecoveryRepo {
  return {
    recoverStuckDeploys: mock().mockResolvedValue([]) as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
    timeoutStuckDeploys: mock().mockResolvedValue([]) as unknown as StartupRecoveryRepo['timeoutStuckDeploys'],
    notifyStackChange: mock().mockResolvedValue(undefined) as unknown as StartupRecoveryRepo['notifyStackChange'],
    findSucceededPostSuccessDeploys: mock().mockResolvedValue([]) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
    clearPostSuccess: mock(() => Promise.resolve()),
    ...overrides,
  };
}

function createWatchdog(): WatchdogController & { startMock: ReturnType<typeof mock> } {
  const startMock = mock();
  return {
    start: startMock as unknown as WatchdogController['start'],
    startMock,
  };
}

describe('performStartupRecovery', () => {
  let timers: TimerMock;

  beforeEach(() => {
    // Fire retry()'s abortableSleep synchronously so tests don't wait on real timers.
    timers = mockSetTimeout({ fireImmediately: true });
  });

  afterEach(() => {
    timers.restore();
  });

  it('starts the watchdog when no rows are recovered', async () => {
    const repo = createRepo();
    const watchdog = createWatchdog();

    await performStartupRecovery(repo, watchdog);

    expect(repo.recoverStuckDeploys).toHaveBeenCalledTimes(1);
    expect(repo.notifyStackChange).not.toHaveBeenCalled();
    expect(watchdog.startMock).toHaveBeenCalledTimes(1);
    expect(watchdog.startMock).toHaveBeenCalledWith(repo);
  });

  it('passes the STARTUP_RECOVERY_MESSAGE mentioning restart and re-trigger guidance', async () => {
    const recoverStuckDeploys = mock().mockResolvedValue([]);
    const repo = createRepo({
      recoverStuckDeploys: recoverStuckDeploys as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
    });

    await performStartupRecovery(repo, createWatchdog());

    const [msg] = recoverStuckDeploys.mock.calls[0] as [string];
    expect(msg).toContain('server restarted');
    expect(msg).toContain('verify');
  });

  it('notifies each recovered row on stack_change with a failed outcome', async () => {
    const recovered = [
      { id: 1, stack: 'plex', host: 'home', action: 'deploy', trigger: 'git_push' },
      { id: 2, stack: 'traefik', host: 'home', action: 'teardown', trigger: 'ui' },
    ];
    const notifyStackChange = mock().mockResolvedValue(undefined);
    const repo = createRepo({
      recoverStuckDeploys: mock().mockResolvedValue(recovered) as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
      notifyStackChange: notifyStackChange as unknown as StartupRecoveryRepo['notifyStackChange'],
    });

    await performStartupRecovery(repo, createWatchdog());

    expect(notifyStackChange).toHaveBeenCalledTimes(2);
    expect(notifyStackChange.mock.calls[0]).toEqual([
      'plex',
      'home',
      { deployId: 1, status: 'failed', action: 'deploy', trigger: 'git_push', message: expect.stringContaining('server restarted') },
    ]);
    expect(notifyStackChange.mock.calls[1]).toEqual([
      'traefik',
      'home',
      { deployId: 2, status: 'failed', action: 'teardown', trigger: 'ui', message: expect.stringContaining('server restarted') },
    ]);
  });

  it('swallows per-row notify errors and continues the loop', async () => {
    const recovered = [
      { id: 1, stack: 'a', host: 'h', action: 'deploy', trigger: 'git_push' },
      { id: 2, stack: 'b', host: 'h', action: 'deploy', trigger: 'git_push' },
    ];
    const notifyStackChange = mock()
      .mockRejectedValueOnce(new Error('notify blew up'))
      .mockResolvedValueOnce(undefined);
    const repo = createRepo({
      recoverStuckDeploys: mock().mockResolvedValue(recovered) as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
      notifyStackChange: notifyStackChange as unknown as StartupRecoveryRepo['notifyStackChange'],
    });
    const watchdog = createWatchdog();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});

    await performStartupRecovery(repo, watchdog);

    expect(notifyStackChange).toHaveBeenCalledTimes(2);
    expect(notifyStackChange.mock.calls[1][0]).toBe('b');
    expect(notifyStackChange.mock.calls[1][1]).toBe('h');
    expect(watchdog.startMock).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it('retries recoverStuckDeploys on transient failure and succeeds', async () => {
    const recoverStuckDeploys = mock()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([]);
    const repo = createRepo({
      recoverStuckDeploys: recoverStuckDeploys as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
    });
    const watchdog = createWatchdog();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});

    await performStartupRecovery(repo, watchdog);

    expect(recoverStuckDeploys).toHaveBeenCalledTimes(2);
    expect(watchdog.startMock).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });

  it('gives up after maxAttempts and still starts the watchdog', async () => {
    const recoverStuckDeploys = mock().mockRejectedValue(new Error('db down'));
    const repo = createRepo({
      recoverStuckDeploys: recoverStuckDeploys as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
    });
    const watchdog = createWatchdog();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});

    await performStartupRecovery(repo, watchdog);

    expect(recoverStuckDeploys).toHaveBeenCalledTimes(3);
    expect(watchdog.startMock).toHaveBeenCalledTimes(1);
    const messages = errSpy.mock.calls.map((c) => String(c[0]));
    expect(messages.some((m) => m.includes('exhausted after 3 attempts'))).toBe(true);
    errSpy.mockRestore();
  });

  describe('orphaned manifest-delete sweep', () => {
    it('removes stacks still in manifest that have succeeded postSuccess rows', async () => {
      const findSucceededPostSuccessDeploys = mock().mockResolvedValue([
        { id: 10, stack: 'orphan-1', host: 'home' },
        { id: 11, stack: 'orphan-2', host: 'home' },
      ]);
      const repo = createRepo({
        findSucceededPostSuccessDeploys: findSucceededPostSuccessDeploys as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
      const manifestReader = {
        listStackNames: mock().mockResolvedValue(new Set(['orphan-1', 'orphan-2'])),
      };

      await performStartupRecovery(repo, createWatchdog(), {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: removeStackFromManifest as unknown as (s: string) => Promise<{ commitSha: string }> },
      });

      expect(findSucceededPostSuccessDeploys).toHaveBeenCalledWith('removeFromManifest');
      expect(removeStackFromManifest).toHaveBeenCalledTimes(2);
      expect(removeStackFromManifest.mock.calls[0]).toEqual(['orphan-1']);
      expect(removeStackFromManifest.mock.calls[1]).toEqual(['orphan-2']);
      expect((repo.clearPostSuccess as Mock<(id: number) => Promise<void>>).mock.calls).toEqual([[10], [11]]);
    });

    it('marks a removal as done when its stack is already gone from the manifest', async () => {
      const repo = createRepo({
        findSucceededPostSuccessDeploys: mock().mockResolvedValue([
          { id: 10, stack: 'ghost', host: 'home' },
        ]) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const removeStackFromManifest = mock();
      const manifestReader = {
        listStackNames: mock().mockResolvedValue(new Set<string>()), // empty: ghost isn't there
      };

      await performStartupRecovery(repo, createWatchdog(), {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: removeStackFromManifest as unknown as (s: string) => Promise<{ commitSha: string }> },
      });

      expect(removeStackFromManifest).not.toHaveBeenCalled();
      expect(repo.clearPostSuccess).toHaveBeenCalledWith(10);
    });

    it('keeps a stack that was deployed again after the removal, and marks the removal as done', async () => {
      const removal = { id: 10, stack: 'plex', host: 'home', deployedSince: true };
      const repo = createRepo({ findSucceededPostSuccessDeploys: () => Promise.resolve([removal]) });
      const removeStackFromManifest = mock(() => Promise.resolve({ commitSha: 'x' }));

      await performStartupRecovery(repo, createWatchdog(), {
        manifestReader: { listStackNames: () => Promise.resolve(new Set(['plex'])) },
        stackRepoWriter: { removeStackFromManifest },
      });

      expect(removeStackFromManifest).not.toHaveBeenCalled();
      expect(repo.clearPostSuccess).toHaveBeenCalledWith(10);
    });

    it('continues after a per-stack failure, and leaves the failed one for the next start', async () => {
      const repo = createRepo({
        findSucceededPostSuccessDeploys: mock().mockResolvedValue([
          { id: 10, stack: 'a', host: 'home' },
          { id: 11, stack: 'b', host: 'home' },
        ]) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const removeStackFromManifest = mock()
        .mockRejectedValueOnce(new Error('disk full'))
        .mockResolvedValueOnce({ commitSha: 'x' });
      const manifestReader = {
        listStackNames: mock().mockResolvedValue(new Set(['a', 'b'])),
      };
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});

      await performStartupRecovery(repo, createWatchdog(), {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: removeStackFromManifest as unknown as (s: string) => Promise<{ commitSha: string }> },
      });

      expect(removeStackFromManifest).toHaveBeenCalledTimes(2);
      expect((repo.clearPostSuccess as Mock<(id: number) => Promise<void>>).mock.calls).toEqual([[11]]);
      errSpy.mockRestore();
    });

    it('deduplicates multiple succeeded rows for the same stack', async () => {
      const repo = createRepo({
        findSucceededPostSuccessDeploys: mock().mockResolvedValue([
          { id: 10, stack: 'dup', host: 'home' },
          { id: 11, stack: 'dup', host: 'home' },
          { id: 12, stack: 'dup', host: 'home' },
        ]) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
      const manifestReader = {
        listStackNames: mock().mockResolvedValue(new Set(['dup'])),
      };

      await performStartupRecovery(repo, createWatchdog(), {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: removeStackFromManifest as unknown as (s: string) => Promise<{ commitSha: string }> },
      });

      expect(removeStackFromManifest).toHaveBeenCalledTimes(1);
      expect(repo.clearPostSuccess).toHaveBeenCalledTimes(3);
    });

    it('skips the sweep entirely when manifestReader or writer is omitted', async () => {
      const findSucceededPostSuccessDeploys = mock().mockResolvedValue([
        { id: 10, stack: 'plex', host: 'home' },
      ]);
      const repo = createRepo({
        findSucceededPostSuccessDeploys: findSucceededPostSuccessDeploys as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });

      await performStartupRecovery(repo, createWatchdog(), {
      });

      expect(findSucceededPostSuccessDeploys).not.toHaveBeenCalled();
    });

    it('starts the watchdog even if the sweep throws', async () => {
      const repo = createRepo({
        findSucceededPostSuccessDeploys: mock().mockRejectedValue(new Error('db down')) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const watchdog = createWatchdog();
      const manifestReader = {
        listStackNames: mock().mockResolvedValue(new Set<string>()),
      };
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});

      await performStartupRecovery(repo, watchdog, {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: (async () => ({ commitSha: 'x' })) },
      });

      expect(watchdog.startMock).toHaveBeenCalledTimes(1);
      errSpy.mockRestore();
    });

    it('aborts the sweep and logs when listStackNames throws', async () => {
      const repo = createRepo({
        findSucceededPostSuccessDeploys: mock().mockResolvedValue([
          { id: 10, stack: 'plex', host: 'home' },
        ]) as unknown as StartupRecoveryRepo['findSucceededPostSuccessDeploys'],
      });
      const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
      const manifestReader = {
        listStackNames: mock().mockRejectedValue(new Error('git read error')),
      };
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      const watchdog = createWatchdog();

      await performStartupRecovery(repo, watchdog, {
        manifestReader,
        stackRepoWriter: { removeStackFromManifest: removeStackFromManifest as unknown as (s: string) => Promise<{ commitSha: string }> },
      });

      expect(removeStackFromManifest).not.toHaveBeenCalled();
      expect(repo.clearPostSuccess).not.toHaveBeenCalled();
      // Watchdog still starts
      expect(watchdog.startMock).toHaveBeenCalledTimes(1);
      const messages = errSpy.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('Failed to read manifest'))).toBe(true);
      errSpy.mockRestore();
    });
  });

  it('passes the signal option through to retry() so shutdown short-circuits the loop', async () => {
    const controller = new AbortController();
    controller.abort(); // pre-aborted: retry() will bail after the first attempt's sleep
    const recoverStuckDeploys = mock().mockRejectedValue(new Error('boom'));
    const repo = createRepo({
      recoverStuckDeploys: recoverStuckDeploys as unknown as StartupRecoveryRepo['recoverStuckDeploys'],
    });
    const watchdog = createWatchdog();
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});

    await performStartupRecovery(repo, watchdog, { signal: controller.signal });

    // fn ran once; abortableSleep rejected synchronously on the already-aborted signal.
    expect(recoverStuckDeploys).toHaveBeenCalledTimes(1);
    expect(watchdog.startMock).toHaveBeenCalledTimes(1);
    errSpy.mockRestore();
  });
});
