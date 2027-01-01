import { describe, expect, it, beforeEach, afterEach, setSystemTime, spyOn } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';
import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
import type { ImageUpdateCheckRepository, ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';

function containerRow(overrides: Partial<DockerContainerEventUpsertRow> = {}): DockerContainerEventUpsertRow {
  return {
    at: new Date('2026-01-01T00:00:00Z'),
    host: 'host1',
    containerId: 'abc123',
    eventType: 'upsert',
    state: 'running',
    name: 'app',
    image: 'redis:7',
    imageDigest: null,
    labels: {},
    ports: [],
    mounts: [],
    composeProject: 'web',
    serviceKey: 'web-app',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    ...overrides,
  };
}

function checkRow(overrides: Partial<ImageUpdateCheckRow> = {}): ImageUpdateCheckRow {
  return {
    host: 'host1',
    stack: 'web',
    image: 'redis:7',
    manifestDigest: null,
    currentTag: '7',
    latestMatchingTag: null,
    latestOverallTag: null,
    updateAvailable: false,
    sourceRepo: null,
    error: null,
    lastErrorAt: null,
    etag: null,
    checkedAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

interface UpsertSuccessCall {
  host: string;
  stack: string;
  image: string;
  updateAvailable: boolean | null;
  latestMatchingTag: string | null;
  etag: string | null;
  manifestDigest: string | null;
  checkedAt: Date;
}

interface CheckResult {
  summary: {
    image: string;
    currentTag: string | null;
    latestMatchingTag: string | null;
    latestOverallTag: string | null;
    updateAvailable: boolean | null;
    sourceRepo: string | null;
    error: string | null;
  };
  etag: string | null;
  digest: string | null;
  refusedForMs?: number;
}

const registryState: { results: Map<string, CheckResult>; refusals: Map<string, number[]>; calls: string[] } = { results: new Map(), refusals: new Map(), calls: [] };

mockModule<typeof import('@/lib/image-updates/registry-client')>('@/lib/image-updates/registry-client', (real) => ({
  ...real,
  checkImageUpdateWithMeta: async (image: string, _labels: Record<string, string>, _digest: string | null, storedEtag: string | null, storedDigest: string | null) => {
    registryState.calls.push(image + '|' + (storedEtag ?? '') + '|' + (storedDigest ?? ''));
    const refusedForMs = registryState.refusals.get(image)?.shift();
    if (refusedForMs !== undefined) {
      return {
        summary: { image, currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: null, sourceRepo: null, error: 'refused' },
        etag: null,
        digest: null,
        refusedForMs,
      };
    }
    return registryState.results.get(image) ?? {
      summary: { image, currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    };
  },
}));

const publishLog: unknown[][] = [];

mockModule<typeof import('@/lib/stacks/image-update-broadcast-service')>(
  '@/lib/stacks/image-update-broadcast-service',
  (real) => ({
    ...real,
    imageUpdateBroadcastService: {
      publish: (events: unknown[]) => {
        publishLog.push(events);
      },
      subscribe: () => () => {},
    },
  }),
);

function createRepoMock(initialRows: ImageUpdateCheckRow[]) {
  let rows = initialRows;
  const upserts: UpsertSuccessCall[] = [];
  const failures: Array<{ host: string; stack: string; image: string; error: string }> = [];
  const deletions: Array<Array<{ host: string; stack: string; image: string }>> = [];
  const repo = {
    getAll: async () => rows,
    getByStack: (host: string, stack: string) => Promise.resolve(rows.filter((r) => r.host === host && r.stack === stack)),
    upsertSuccess: async (check: UpsertSuccessCall) => {
      upserts.push(check);
      rows = rows.filter((r) => !(r.host === check.host && r.stack === check.stack && r.image === check.image));
      rows.push({ ...check, error: null, lastErrorAt: null, checkedAt: check.checkedAt } as ImageUpdateCheckRow);
    },
    upsertFailure: async (host: string, stack: string, image: string, error: string, at: Date) => {
      failures.push({ host, stack, image, error });
      const prior = rows.find((r) => r.host === host && r.stack === stack && r.image === image);
      rows = rows.filter((r) => r !== prior);
      rows.push({ ...(prior ?? checkRow({ host, stack, image, currentTag: null, checkedAt: at })), error, lastErrorAt: at });
    },
    deleteMissing: async (keep: Array<{ host: string; stack: string; image: string }>) => {
      deletions.push(keep);
    },
    isRefreshDue: async () => rows.length === 0,
  };
  return { repo: repo as unknown as ImageUpdateCheckRepository, upserts, failures, deletions, currentRows: () => rows };
}

const HOUR = 3_600_000;
const INTERVAL = 12 * HOUR;

async function buildRefresher(rows: ImageUpdateCheckRow[], containers: DockerContainerEventUpsertRow[], intervalMs = INTERVAL) {
  const { ImageUpdateRefresher } = await import('../update-refresher');
  const repoMock = createRepoMock(rows);
  const refresher = new ImageUpdateRefresher({
    repo: repoMock.repo,
    loadContainers: async () => containers,
    intervalMs,
  });
  return { refresher, ...repoMock };
}

describe('ImageUpdateRefresher', () => {
  let timers: TimerMock;
  let clock = 0;

  beforeEach(() => {
    registryState.calls = [];
    registryState.results = new Map();
    registryState.refusals = new Map();
    publishLog.length = 0;
    clock = Date.parse('2026-01-03T00:00:00Z');
    setSystemTime(clock);
    timers = mockSetTimeout();
  });

  afterEach(() => {
    setSystemTime();
    timers.restore();
  });

  function letTimePass(ms: number) {
    clock += ms;
    setSystemTime(clock);
  }

  /** Lets the time pass until the next timer of the refresher and runs what it starts. */
  async function nextWake() {
    const [timer] = timers.pending;
    letTimePass(timer.delayMs);
    const due = timers.scheduled.length;
    void timers.fire(timer);
    await untilScheduled(due + 1);
  }

  /** `waitForCondition` needs real timers, which this file replaces. */
  async function until(condition: () => boolean, eachTurn: () => void = () => {}) {
    for (let turn = 0; !condition(); turn++) {
      if (turn > 5000) throw new Error('the condition never became true');
      eachTurn();
      await Promise.resolve();
    }
  }

  const untilScheduled = (count: number) => until(() => timers.scheduled.length >= count);

  function endNextPause() {
    for (const timer of timers.pending.slice(0, 1)) {
      letTimePass(timer.delayMs);
      void timers.fire(timer);
    }
  }

  it.each([
    { rows: 'stale rows', stored: () => [checkRow({ checkedAt: new Date(clock - 13 * HOUR) })] },
    { rows: 'no rows', stored: () => [] },
  ])('start with $rows checks every image at once and again one interval later', async ({ stored }) => {
    const { refresher, upserts } = await buildRefresher(stored(), [containerRow()]);
    const startedAt = clock;
    await refresher.start();

    await nextWake();
    expect(clock).toBe(startedAt);
    expect(upserts).toHaveLength(1);

    while (upserts.length < 2) await nextWake();
    expect(clock).toBe(startedAt + INTERVAL);
    refresher.stop();
  });

  it('start with fresh rows checks one interval after the newest checked_at', async () => {
    const { refresher, upserts } = await buildRefresher(
      [checkRow({ checkedAt: new Date(clock - 5 * HOUR) }), checkRow({ image: 'app:1', checkedAt: new Date(clock - 2 * HOUR) })],
      [containerRow()],
    );
    const startedAt = clock;
    await refresher.start();

    while (upserts.length === 0) await nextWake();
    expect(clock).toBe(startedAt + 10 * HOUR);
    refresher.stop();
  });

  it('a start that could not read the rows can be repeated', async () => {
    const { refresher, repo } = await buildRefresher([], [containerRow()]);
    spyOn(repo, 'getAll').mockRejectedValueOnce(new Error('db down'));
    expect(await refresher.start().catch((err: unknown) => err)).toEqual(new Error('db down'));
    expect(timers.scheduled).toHaveLength(0);

    await refresher.start();
    expect(timers.scheduled).toHaveLength(1);
  });

  it('a background check that fails is logged and the next one still comes', async () => {
    const { ImageUpdateRefresher } = await import('../update-refresher');
    const refresher = new ImageUpdateRefresher({
      repo: createRepoMock([]).repo,
      loadContainers: () => Promise.reject(new Error('db exploded')),
      intervalMs: INTERVAL,
    });
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    await refresher.start();
    await nextWake();
    expect(errSpy.mock.calls[0][0]).toContain('background check failed');
    expect(timers.pending).toHaveLength(1);
    errSpy.mockRestore();
  });

  it('start is idempotent and stop cancels the pending timer', async () => {
    const { refresher } = await buildRefresher([], []);
    await Promise.all([refresher.start(), refresher.start()]);
    await refresher.start();
    expect(timers.scheduled).toHaveLength(1);

    refresher.stop();
    expect(timers.pending).toHaveLength(0);
  });

  describe('when a registry refuses', () => {
    const MINUTE = 60_000;
    const twoImages = [containerRow({ image: 'app:1' }), containerRow({ image: 'redis:7' })];
    const refuseTimes = (image: string, times: number, pauseMs = MINUTE) => registryState.refusals.set(image, Array<number>(times).fill(pauseMs));
    const asked = () => registryState.calls.map((call) => call.split('|')[0]);
    const errorOf = (rows: ImageUpdateCheckRow[], image: string) => rows.find((row) => row.image === image)?.error;

    async function runWithPauses<T>(run: Promise<T>): Promise<T> {
      let finished = false;
      const done = run.finally(() => { finished = true; });
      await until(() => finished, endNextPause);
      return await done;
    }

    it('waits as long as it says and goes on with the refused image', async () => {
      refuseTimes('app:1', 1, 42_000);
      const { refresher, failures } = await buildRefresher([], twoImages);
      const result = await runWithPauses(refresher.tick());

      expect(timers.delays).toEqual([42_000]);
      expect(asked()).toEqual(['app:1', 'app:1', 'redis:7']);
      expect(result).toMatchObject({ checked: 2, failed: 0 });
      expect(failures).toEqual([]);
    });

    it('checks the images of other registries in the meantime', async () => {
      refuseTimes('app:1', 1);
      const { refresher, upserts } = await buildRefresher([], [...twoImages, containerRow({ image: 'ghcr.io/o/a:1' }), containerRow({ image: 'ghcr.io/o/b:1' })]);
      const run = refresher.tick();
      await until(() => upserts.length === 2);

      expect(upserts.map((upsert) => upsert.image)).toEqual(['ghcr.io/o/a:1', 'ghcr.io/o/b:1']);
      expect(timers.pending).toHaveLength(1);
      await runWithPauses(run);
    });

    it('does not ask again for an image that a page checked during the wait', async () => {
      refuseTimes('app:1', 1);
      const { refresher, repo } = await buildRefresher([], twoImages);
      const run = refresher.tick();
      await untilScheduled(1);
      for (const image of ['app:1', 'redis:7']) {
        await repo.upsertSuccess({ host: 'host1', stack: 'web', image, currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, etag: null, manifestDigest: null, checkedAt: new Date(clock) });
      }
      await runWithPauses(run);
      expect(asked()).toEqual(['app:1']);
    });

    it('stores a failure after ten minutes, waits for no other image in this run, and tries again an hour later', async () => {
      refuseTimes('app:1', 11);
      refuseTimes('redis:7', 1);
      const { refresher, currentRows, failures } = await buildRefresher([], twoImages);
      const startedAt = clock;
      await refresher.start();
      await until(() => failures.length === 2, endNextPause);
      expect(clock - startedAt).toBe(10 * MINUTE);
      expect(asked()).toEqual([...Array<string>(11).fill('app:1'), 'redis:7']);

      registryState.calls = [];
      await untilScheduled(timers.scheduled.length + 1);
      while (registryState.calls.length === 0) await nextWake();
      expect(clock - startedAt).toBeWithin(70 * MINUTE, 73 * MINUTE);
      expect(errorOf(currentRows(), 'app:1')).toBeNull();
    });

    it('does not wait for a limit that lasts longer than ten minutes', async () => {
      refuseTimes('app:1', 1, 6 * HOUR);
      const { refresher } = await buildRefresher([], twoImages);
      expect(await refresher.tick()).toMatchObject({ checked: 1, failed: 1 });
      expect(timers.delays).toEqual([]);
    });

    it('stops at once while it waits', async () => {
      refuseTimes('app:1', 1);
      const { refresher } = await buildRefresher([], twoImages);
      const run = refresher.tick();
      await untilScheduled(1);
      refresher.stop();
      await run;
      expect(asked()).toEqual(['app:1']);
      expect(timers.pending).toHaveLength(0);
    });

    it('checks an image again within minutes after a page got no answer, and tells open pages', async () => {
      const { refresher, repo, currentRows } = await buildRefresher([checkRow({ checkedAt: new Date(clock) })], [containerRow()]);
      const refusedAt = clock;
      await refresher.start();
      await repo.upsertFailure('host1', 'web', 'redis:7', 'refused', new Date(clock));

      while (registryState.calls.length === 0) await nextWake();
      expect(clock - refusedAt).toBeWithin(MINUTE, 5 * MINUTE);
      expect(errorOf(currentRows(), 'redis:7')).toBeNull();
      expect(publishLog).toEqual([[{ stack: 'web', host: 'host1', image: 'redis:7' }]]);
      refresher.stop();
    });

    it('asks only once more when the failure had another reason', async () => {
      registryState.results.set('redis:7', {
        summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: null, sourceRepo: null, error: 'no such image' },
        etag: null,
        digest: null,
      });
      const { refresher, repo } = await buildRefresher([checkRow({ checkedAt: new Date(clock) })], [containerRow()]);
      const startedAt = clock;
      await refresher.start();
      await repo.upsertFailure('host1', 'web', 'redis:7', 'no such image', new Date(clock));

      while (clock < startedAt + INTERVAL - HOUR) await nextWake();
      expect(asked()).toEqual(['redis:7']);
      refresher.stop();
    });
  });

  it('neither asks for nor announces an image again that a manual check stored while the tick ran', async () => {
    const found = {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: '7.4.2', latestOverallTag: null, updateAvailable: true, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    };
    registryState.results.set('redis:7', found);
    const { refresher, repo } = await buildRefresher(
      [checkRow({ image: 'app:1' }), checkRow()],
      [containerRow({ image: 'app:1' }), containerRow({ containerId: 'def456' })],
    );
    const upsertSuccess = repo.upsertSuccess.bind(repo);
    const upsertSpy = spyOn(repo, 'upsertSuccess').mockImplementationOnce(async (check) => {
      await upsertSuccess(check);
      await upsertSuccess({ ...found.summary, host: 'host1', stack: 'web', etag: null, manifestDigest: null, checkedAt: new Date(clock) });
    });

    const result = await refresher.tick();

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    expect(registryState.calls).toEqual(['app:1||']);
    expect(result).toEqual({ checked: 1, changed: 0, failed: 0 });
    expect(publishLog).toEqual([]);
  });

  it.each(['getByStack', 'upsertSuccess'] as const)('announces what is already stored when %s fails later in the tick', async (method) => {
    registryState.results.set('app:1', {
      summary: { image: 'app:1', currentTag: '1', latestMatchingTag: '1.1', latestOverallTag: null, updateAvailable: true, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    });
    const { refresher, repo, upserts } = await buildRefresher(
      [checkRow({ image: 'app:1' }), checkRow()],
      [containerRow({ image: 'app:1' }), containerRow({ containerId: 'def456' })],
    );
    const dbDown = new Error('db down');
    const original = (repo[method] as (...args: unknown[]) => Promise<unknown>).bind(repo);
    let calls = 0;
    spyOn(repo, method).mockImplementation(((...args: unknown[]) => (++calls === 2 ? Promise.reject(dbDown) : original(...args))) as never);

    const error: unknown = await refresher.tick().catch((err: unknown) => err);

    expect(error).toBe(dbDown);
    expect(upserts[0].image).toBe('app:1');
    expect(publishLog).toEqual([[{ stack: 'web', host: 'host1', image: 'app:1' }]]);
  });

  it('tick checks each distinct (host, stack, image) once and sweeps rows missing from the snapshot', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      etag: '"e1"',
      digest: null,
    });
    const { refresher, upserts, deletions } = await buildRefresher(
      [checkRow(), checkRow({ host: 'host2', image: 'ghost:1' })],
      [
        containerRow({ containerId: 'a' }),
        containerRow({ containerId: 'b' }),
        containerRow({ host: 'host2', image: 'traefik:v3.1', composeProject: 'edge' }),
      ],
    );
    const result = await refresher.tick();

    expect(result).toEqual({ checked: 2, changed: 0, failed: 0 });
    expect(registryState.calls).toEqual(['redis:7||', 'traefik:v3.1||']);
    expect(upserts).toHaveLength(2);
    expect(deletions).toEqual([
      [
        { host: 'host1', stack: 'web', image: 'redis:7' },
        { host: 'host2', stack: 'edge', image: 'traefik:v3.1' },
      ],
    ]);
  });

  it('an empty container snapshot skips the tick and leaves persisted rows untouched', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    });
    const { refresher, upserts, deletions } = await buildRefresher([checkRow()], []);
    const result = await refresher.tick();

    expect(result).toEqual({ checked: 0, changed: 0, failed: 0 });
    expect(upserts).toHaveLength(0);
    expect(deletions).toHaveLength(0);
  });

  it('two stacks sharing an image ref get their own rows and their own changed events', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: '7.4.2', latestOverallTag: '8.0.0', updateAvailable: true, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    });
    const { refresher, upserts } = await buildRefresher(
      [checkRow({ updateAvailable: false }), checkRow({ stack: 'api', updateAvailable: false })],
      [
        containerRow({ containerId: 'a', composeProject: 'web' }),
        containerRow({ containerId: 'b', composeProject: 'api' }),
      ],
    );
    const result = await refresher.tick();

    expect(result).toEqual({ checked: 2, changed: 2, failed: 0 });
    expect(upserts).toHaveLength(2);
    expect(upserts.map((upsert) => upsert.stack)).toEqual(['web', 'api']);
  });

  it('tick sends the stored etag on the next check', async () => {
    const { refresher } = await buildRefresher(
      [checkRow({ image: 'myapp:latest', etag: '"stored-etag"' })],
      [containerRow({ image: 'myapp:latest', imageDigest: 'sha256:' + 'a'.repeat(64) })],
    );
    await refresher.tick();
    expect(registryState.calls).toEqual(['myapp:latest|"stored-etag"|']);
  });

  it('tick publishes a change event when the update state moves', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: '7.4.2', latestOverallTag: null, updateAvailable: true, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    });
    const { refresher } = await buildRefresher([checkRow({ updateAvailable: false, latestMatchingTag: null })], [containerRow()]);
    const result = await refresher.tick();

    expect(result).toEqual({ checked: 1, changed: 1, failed: 0 });
    expect(publishLog).toHaveLength(1);
    expect(publishLog[0]).toEqual([
      { stack: 'web', host: 'host1', image: 'redis:7' },
    ]);
  });

  it('tick does not publish for a first-ever row', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: '7.4.2', latestOverallTag: null, updateAvailable: true, sourceRepo: null, error: null },
      etag: null,
      digest: null,
    });
    const { refresher } = await buildRefresher([], [containerRow()]);
    await refresher.tick();
    expect(publishLog).toHaveLength(0);
  });

  it('a failed check records the error and keeps the prior tags', async () => {
    registryState.results.set('redis:7', {
      summary: { image: 'redis:7', currentTag: '7', latestMatchingTag: null, latestOverallTag: null, updateAvailable: null, sourceRepo: null, error: 'Docker Hub returned 503 for library/redis' },
      etag: null,
      digest: null,
    });
    const { refresher, upserts, failures } = await buildRefresher([checkRow()], [containerRow()]);
    const result = await refresher.tick();

    expect(result).toEqual({ checked: 0, changed: 0, failed: 1 });
    expect(upserts).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toBe('Docker Hub returned 503 for library/redis');
    expect(publishLog).toHaveLength(0);
  });

  it('a concurrent tick on the same refresher returns null instead of stacking work', async () => {
    const { ImageUpdateRefresher } = await import('../update-refresher');
    const repoMock = createRepoMock([]);
    let releaseLoad: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const slow = new ImageUpdateRefresher({
      repo: repoMock.repo,
      loadContainers: async () => {
        await gate;
        return [containerRow()];
      },
      intervalMs: INTERVAL,
    });

    const first = slow.tick();
    const second = await slow.tick();
    expect(second).toBeNull();

    releaseLoad();
    expect(await first).toEqual({ checked: 1, changed: 0, failed: 0 });
  });
});
