import { describe, it, expect, mock, spyOn, type Mock } from 'bun:test';
import { finishInterruptedRemovals, performStartupRecovery, type StackRemovalRepo, type StartupRecoveryRepo } from '../startup-recovery';

function createRepo(overrides: Partial<StartupRecoveryRepo> = {}): StartupRecoveryRepo {
  return {
    recoverStuckDeploys: mock().mockResolvedValue([]),
    notifyStackChange: mock().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createRemovalRepo(overrides: Partial<StackRemovalRepo> = {}): StackRemovalRepo {
  return {
    findSucceededPostSuccessDeploys: mock().mockResolvedValue([]),
    clearPostSuccess: mock(() => Promise.resolve()),
    ...overrides,
  };
}

describe('performStartupRecovery', () => {
  it('recovers with the age of this process and a message that names the restart', async () => {
    const recoverStuckDeploys = mock().mockResolvedValue([]);
    const uptime = spyOn(process, 'uptime').mockReturnValue(4321);

    await performStartupRecovery(createRepo({ recoverStuckDeploys }));
    uptime.mockRestore();

    const [msg, uptimeSeconds] = recoverStuckDeploys.mock.calls[0] as [string, number];
    expect(uptimeSeconds).toBe(4321);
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
      recoverStuckDeploys: mock().mockResolvedValue(recovered),
      notifyStackChange,
    });

    await performStartupRecovery(repo);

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
      recoverStuckDeploys: mock().mockResolvedValue(recovered),
      notifyStackChange,
    });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});

    await performStartupRecovery(repo);

    expect(notifyStackChange).toHaveBeenCalledTimes(2);
    expect(notifyStackChange.mock.calls[1][0]).toBe('b');
    expect(notifyStackChange.mock.calls[1][1]).toBe('h');
    errSpy.mockRestore();
  });

  it('rejects when the interrupted deploys cannot be read, so that the caller tries again', async () => {
    const repo = createRepo({ recoverStuckDeploys: () => Promise.reject(new Error('db down')) });
    const failure = await performStartupRecovery(repo).catch((err: unknown) => err);
    expect(failure).toEqual(new Error('db down'));
  });
});

describe('finishInterruptedRemovals', () => {
  it('removes stacks still in manifest that have succeeded postSuccess rows', async () => {
    const findSucceededPostSuccessDeploys = mock().mockResolvedValue([
      { id: 10, stack: 'orphan-1', host: 'home' },
      { id: 11, stack: 'orphan-2', host: 'home' },
    ]);
    const repo = createRemovalRepo({
      findSucceededPostSuccessDeploys,
    });
    const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
    const manifestReader = {
      listStackNames: mock().mockResolvedValue(new Set(['orphan-1', 'orphan-2'])),
    };

    await finishInterruptedRemovals(repo, manifestReader, { removeStackFromManifest });

    expect(findSucceededPostSuccessDeploys).toHaveBeenCalledWith('removeFromManifest');
    expect(removeStackFromManifest).toHaveBeenCalledTimes(2);
    expect(removeStackFromManifest.mock.calls[0]).toEqual(['orphan-1']);
    expect(removeStackFromManifest.mock.calls[1]).toEqual(['orphan-2']);
    expect((repo.clearPostSuccess as Mock<(id: number) => Promise<void>>).mock.calls).toEqual([[10], [11]]);
  });

  it('marks a removal as done when its stack is already gone from the manifest', async () => {
    const repo = createRemovalRepo({
      findSucceededPostSuccessDeploys: mock().mockResolvedValue([
        { id: 10, stack: 'ghost', host: 'home' },
      ]),
    });
    const removeStackFromManifest = mock();
    const manifestReader = {
      listStackNames: mock().mockResolvedValue(new Set<string>()), // empty: ghost isn't there
    };

    await finishInterruptedRemovals(repo, manifestReader, { removeStackFromManifest });

    expect(removeStackFromManifest).not.toHaveBeenCalled();
    expect(repo.clearPostSuccess).toHaveBeenCalledWith(10);
  });

  it('keeps a stack that was deployed again after the removal, and marks the removal as done', async () => {
    const removal = { id: 10, stack: 'plex', host: 'home', deployedSince: true };
    const repo = createRemovalRepo({ findSucceededPostSuccessDeploys: () => Promise.resolve([removal]) });
    const removeStackFromManifest = mock(() => Promise.resolve({ commitSha: 'x' }));

    await finishInterruptedRemovals(repo, { listStackNames: () => Promise.resolve(new Set(['plex'])) }, { removeStackFromManifest });

    expect(removeStackFromManifest).not.toHaveBeenCalled();
    expect(repo.clearPostSuccess).toHaveBeenCalledWith(10);
  });

  it('continues after a per-stack failure, then rejects so that the caller tries the failed one again', async () => {
    const repo = createRemovalRepo({
      findSucceededPostSuccessDeploys: mock().mockResolvedValue([
        { id: 10, stack: 'a', host: 'home' },
        { id: 11, stack: 'b', host: 'home' },
      ]),
    });
    const removeStackFromManifest = mock()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce({ commitSha: 'x' });
    const manifestReader = {
      listStackNames: mock().mockResolvedValue(new Set(['a', 'b'])),
    };

    const failure = await finishInterruptedRemovals(repo, manifestReader, { removeStackFromManifest }).catch((err: unknown) => err);

    expect(failure).toEqual(new Error('a: disk full'));
    expect(removeStackFromManifest).toHaveBeenCalledTimes(2);
    expect((repo.clearPostSuccess as Mock<(id: number) => Promise<void>>).mock.calls).toEqual([[11]]);
  });

  it('deduplicates multiple succeeded rows for the same stack', async () => {
    const repo = createRemovalRepo({
      findSucceededPostSuccessDeploys: mock().mockResolvedValue([
        { id: 10, stack: 'dup', host: 'home' },
        { id: 11, stack: 'dup', host: 'home' },
        { id: 12, stack: 'dup', host: 'home' },
      ]),
    });
    const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
    const manifestReader = {
      listStackNames: mock().mockResolvedValue(new Set(['dup'])),
    };

    await finishInterruptedRemovals(repo, manifestReader, { removeStackFromManifest });

    expect(removeStackFromManifest).toHaveBeenCalledTimes(1);
    expect(repo.clearPostSuccess).toHaveBeenCalledTimes(3);
  });

  it('removes nothing and rejects when the manifest cannot be read, so that the caller tries again', async () => {
    const repo = createRemovalRepo({
      findSucceededPostSuccessDeploys: mock().mockResolvedValue([
        { id: 10, stack: 'plex', host: 'home' },
      ]),
    });
    const removeStackFromManifest = mock().mockResolvedValue({ commitSha: 'x' });
    const manifestReader = {
      listStackNames: mock().mockRejectedValue(new Error('git read error')),
    };

    const failure = await finishInterruptedRemovals(repo, manifestReader, { removeStackFromManifest }).catch((err: unknown) => err);

    expect(failure).toEqual(new Error('git read error'));
    expect(removeStackFromManifest).not.toHaveBeenCalled();
    expect(repo.clearPostSuccess).not.toHaveBeenCalled();
  });
});
