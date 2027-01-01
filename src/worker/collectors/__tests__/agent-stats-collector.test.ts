import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { AgentStatsCollector } from '../agent-stats-collector';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import type { NewDockerStat } from '@/lib/database/repositories/stats-repository';
import { fixedStream, type StreamConnector } from '@/lib/test/agent-sse-stream-fixtures';
import { fakePool } from '@/lib/test/fake-pool';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { mockSetTimeout, mockSetInterval, type TimerMock } from '@/lib/test/mock-timers';

/** Create a mock DatabaseClient that captures insertDockerStats calls */
function createMockDb() {
  const insertedRows: NewDockerStat[][] = [];
  const upsertedMetadata: { entity: string; key: string; value: string }[] = [];
  return {
    db: {
      getPool: () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
      }),
    } as any,
    insertedRows,
    upsertedMetadata,
    /** Patch the repository after construction */
    patchRepository(collector: AgentStatsCollector) {
      const repo = (collector as any).repository;
      const metaRepo = (collector as any).entityMetadataRepository;
      repo.insertDockerStats = async (rows: NewDockerStat[]) => {
        insertedRows.push(rows);
      };
      metaRepo.upsertEntityMetadataBatch = async (entries: { entity: string; key: string; value: string }[]) => {
        upsertedMetadata.push(...entries);
      };
    },
  };
}

/** Resolves when the collector's pendingRows buffer receives its first row. */
function watchFirstPush(collector: AgentStatsCollector): Promise<void> {
  let mark = () => {};
  const queued = new Promise<void>(resolve => { mark = resolve; });
  const pendingRows = (collector as any).pendingRows as NewDockerStat[];
  const originalPush = pendingRows.push.bind(pendingRows);
  pendingRows.push = ((...rows: NewDockerStat[]) => {
    const result = originalPush(...rows);
    mark();
    return result;
  }) as typeof pendingRows.push;
  return queued;
}

const defaultConfig = {
  docker: { enabled: true },
  collection: { interval: 1000 },
} as any;

const sampleHost: ManagedHost = {
  id: 1,
  name: 'homeserver',
  agentUrl: 'http://192.168.1.10:9090',
  capabilities: { docker: true },
  agentVersion: '0.1.0',
  agentImage: null,
  agentImageTag: null,
  agentImageDigest: null,
  agentOutOfDate: false,
  failure: null,
  status: 'healthy',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  lastSweptAt: null,
  agentUpdate: null,
  tlsEnrollment: null,
};

const sampleAgentEvent = {
  containerId: 'abc123def456',
  containerName: 'plex',
  image: 'plexinc/plex-media-server:latest',
  cpuPercent: 12.5,
  memoryUsage: 536870912,
  memoryLimit: 8589934592,
  memoryPercent: 6.25,
  networkRxBytesPerSec: 1024,
  networkTxBytesPerSec: 512,
  blockReadBytesPerSec: 2048,
  blockWriteBytesPerSec: 1024,
  timestamp: '2026-03-13T12:00:00.000Z',
};

describe('AgentStatsCollector', () => {
  let mockDb: ReturnType<typeof createMockDb>;
  let abortController: AbortController;

  beforeEach(() => {
    mockDb = createMockDb();
    abortController = new AbortController();
  });

  it('has the correct name', () => {
    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController,
    );
    expect(collector.name).toBe('AgentStatsCollector[homeserver]');
  });

  it('writes stats and container details with a time limit', async () => {
    const written: string[] = [];
    const pool = fakePool((sql) => {
      const table = /INSERT INTO (\w+)/.exec(sql)?.[1];
      if (table) written.push(table);
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const collector = new AgentStatsCollector(
      { getPool: () => pool } as unknown as DatabaseClient, defaultConfig as WorkerConfig, sampleHost, () => Promise.resolve('test-token'),
      abortController, fixedStream([sampleAgentEvent]),
    );

    await collector['collect']();

    expect(written).toEqual(['entity_metadata', 'docker_stats']);
  });

  it('shapes SSE events into a domain-shaped NewDockerStat', async () => {
    const streamConnector = fixedStream([sampleAgentEvent]);

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    // Run collection: the fixture stream ends after one event, so collect() returns
    await (collector as any).collect();

    expect(mockDb.insertedRows).toHaveLength(1);
    const row = mockDb.insertedRows[0][0];
    expect(row.host).toBe('homeserver');
    expect(row.containerId).toBe('abc123def456');
    expect(row.containerName).toBe('plex');
    expect(row.image).toBe('plexinc/plex-media-server:latest');
    expect(row.cpuPercent).toBe(12.5);
    expect(row.memoryUsage).toBe(536870912);
    expect(row.memoryLimit).toBe(8589934592);
    expect(row.memoryPercent).toBe(6.25);
    expect(row.networkRxBytesPerSec).toBe(1024);
    expect(row.networkTxBytesPerSec).toBe(512);
    expect(row.blockReadBytesPerSec).toBe(2048);
    expect(row.blockWriteBytesPerSec).toBe(1024);
  });

  it('connects with the configured agent URL, path, and signer', async () => {
    const connectSpy = mock(fixedStream([]));

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, connectSpy as unknown as StreamConnector,
    );
    mockDb.patchRepository(collector);

    await (collector as any).collect();

    expect(connectSpy).toHaveBeenCalledTimes(1);
    const callArgs = connectSpy.mock.calls[0][0] as { agentUrl: string; path: string; signal: AbortSignal };
    expect(callArgs.agentUrl).toBe('http://192.168.1.10:9090');
    expect(callArgs.path).toBe('/stats/stream');
    expect(callArgs.signal).toBe(abortController.signal);
  });

  it('upserts entity metadata for each container', async () => {
    const streamConnector = fixedStream([sampleAgentEvent]);

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    await (collector as any).collect();

    // Should upsert name and image for the container
    const nameUpsert = mockDb.upsertedMetadata.find(m => m.key === 'name');
    expect(nameUpsert).toBeDefined();
    expect(nameUpsert!.entity).toBe('homeserver/abc123def456');
    expect(nameUpsert!.value).toBe('plex');

    const imageUpsert = mockDb.upsertedMetadata.find(m => m.key === 'image');
    expect(imageUpsert).toBeDefined();
    expect(imageUpsert!.value).toBe('plexinc/plex-media-server:latest');

    expect(mockDb.upsertedMetadata.find(m => m.key === 'service_key')).toBeUndefined();
  });

  it('propagates a connection failure from the stream connector', async () => {
    const streamConnector: StreamConnector = async () => {
      throw new Error('Agent returned 401: Unauthorized');
    };

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    await expect((collector as any).collect()).rejects.toThrow('Agent returned 401');
  });

  async function rowsCollectedFrom(frames: unknown[], connector = fixedStream(frames)): Promise<NewDockerStat[]> {
    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, connector,
    );
    mockDb.patchRepository(collector);
    await (collector as any).collect();
    return mockDb.insertedRows.flat();
  }

  it.each([
    ['null', null, 'the whole body: '],
    ['a number', 42, 'the whole body: '],
    ['an error with no container', { error: 'connection lost' }, 'containerId: '],
    ['a missing name', { ...sampleAgentEvent, containerName: undefined }, 'containerName: '],
    ['a NUL in the image', { ...sampleAgentEvent, image: 'plex\0' }, 'image: '],
    ['a time that is not one', { ...sampleAgentEvent, timestamp: 'soon' }, 'timestamp: '],
    ['a number sent as text', { ...sampleAgentEvent, cpuPercent: '12' }, 'cpuPercent: '],
    ['a byte count with a fraction', { ...sampleAgentEvent, memoryUsage: 1.5 }, 'memoryUsage: '],
    ['a byte count past 2^63', { ...sampleAgentEvent, memoryLimit: 1e19 }, 'memoryLimit: '],
  ])('skips and logs an entry that is %s, and goes on with the stream', async (_label, entry, field) => {
    using errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    const rows = await rowsCollectedFrom([entry, sampleAgentEvent]);

    expect(rows.map((row) => row.containerName)).toEqual(['plex']);
    const logged = errorSpy.mock.calls.map(([line]) => String(line));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toStartWith(`[AgentStatsCollector[homeserver]] Skipped a stats entry the agent sent in the wrong shape: ${field}`);
  });

  it('logs a wrong shape that keeps coming once, and another one beside it', async () => {
    using errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    await rowsCollectedFrom([{ error: 'a' }, { error: 'b' }, { ...sampleAgentEvent, image: 7 }, { error: 'c' }]);

    expect(errorSpy).toHaveBeenCalledTimes(2);
  });

  it('logs a wrong shape that keeps coming again after a minute, and not before', async () => {
    using errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    let now = 1_000_000;
    using clock = spyOn(Date, 'now').mockReturnValue(now);
    const loggedAfter: number[] = [];

    await rowsCollectedFrom([], (() => (async function* () {
      for (const wait of [0, 59_000, 1_000]) {
        now += wait;
        clock.mockReturnValue(now);
        yield { error: 'a' };
        loggedAfter.push(errorSpy.mock.calls.length);
      }
    })()) as unknown as StreamConnector);

    expect(loggedAfter).toEqual([1, 1, 2]);
  });

  it('accepts what an agent on v0.3.0 sends: nanoseconds, the cgroup v1 "no limit" and fields added later', async () => {
    const rows = await rowsCollectedFrom([
      { ...sampleAgentEvent, containerName: 'plex', timestamp: '2026-03-13T12:00:00.123456789Z', memoryLimit: Number('9223372036854771712'), added: true },
      { ...sampleAgentEvent, containerName: 'sonarr', timestamp: '2026-03-13T13:00:00.5+01:00' },
    ]);

    expect(rows.map((row) => row.containerName)).toEqual(['plex', 'sonarr']);
  });

  it('survives a failed batch insert without throwing', async () => {
    let insertCallCount = 0;
    const events = [sampleAgentEvent, { ...sampleAgentEvent, containerId: 'def456', containerName: 'sonarr' }];
    const streamConnector = fixedStream(events);

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    const repo = (collector as any).repository;
    const metaRepo = (collector as any).entityMetadataRepository;
    metaRepo.upsertEntityMetadataBatch = async () => {};
    repo.insertDockerStats = async () => {
      insertCallCount++;
      throw new Error('DB write failed');
    };

    const origError = console.error;
    const errorMessages: string[] = [];
    console.error = (...args: unknown[]) => { errorMessages.push(String(args[0])); };
    try {
      await (collector as any).collect();
    } finally {
      console.error = origError;
    }

    // Both events flushed as one batch; flush failure was logged, not thrown
    expect(insertCallCount).toBe(1);
    expect(errorMessages.some(m => m.includes('Failed to insert batch of 2 stats rows'))).toBe(true);
  });

  it('retries entity metadata upsert on failure', async () => {
    let upsertCallCount = 0;
    const insertedCount = { value: 0 };
    const events = [sampleAgentEvent, sampleAgentEvent];
    const streamConnector = fixedStream(events);

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    const repo = (collector as any).repository;
    const metaRepo = (collector as any).entityMetadataRepository;
    // First upsert call throws (first event), second succeeds (retry on second event)
    metaRepo.upsertEntityMetadataBatch = async () => {
      upsertCallCount++;
      if (upsertCallCount === 1) throw new Error('DB connection lost');
    };
    repo.insertDockerStats = async (rows: NewDockerStat[]) => { insertedCount.value += rows.length; };

    const origError = console.error;
    console.error = () => {};
    try {
      await (collector as any).collect();
    } finally {
      console.error = origError;
    }

    // Both events should still produce stats (error doesn't prevent stat insertion)
    expect(insertedCount.value).toBe(2);
    // Container was NOT added to knownContainers on first failure, so second event retries upsert
    expect(upsertCallCount).toBe(2);
  });

  it('batches events arriving before a flush into one insert', async () => {
    const event2 = {
      ...sampleAgentEvent,
      containerId: 'def789ghi012',
      containerName: 'sonarr',
      image: 'linuxserver/sonarr:latest',
      cpuPercent: 3.2,
    };
    const streamConnector = fixedStream([sampleAgentEvent, event2]);

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    await (collector as any).collect();

    // Both events arrived within one flush window: one multi-row insert
    expect(mockDb.insertedRows).toHaveLength(1);
    expect(mockDb.insertedRows[0]).toHaveLength(2);
    expect(mockDb.insertedRows[0][0].containerName).toBe('plex');
    expect(mockDb.insertedRows[0][1].containerName).toBe('sonarr');
  });

  it('flushes accumulated rows on the interval while the stream stays open', async () => {
    let releaseSecondEvent: () => void = () => {};
    const secondEventGate = new Promise<void>(resolve => { releaseSecondEvent = resolve; });

    const streamConnector: StreamConnector = async function* () {
      yield sampleAgentEvent;
      // Hold the stream open past the 150 ms flush interval
      await secondEventGate;
      yield { ...sampleAgentEvent, containerId: 'def456', containerName: 'sonarr' };
    } as unknown as StreamConnector;

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    // Wait for the first row instead of sleeping past the real 150ms FLUSH_INTERVAL_MS.
    const firstRowQueued = watchFirstPush(collector);

    // Capture the flush interval so the test drives the real interval wiring without the 150ms wait.
    const intervals = mockSetInterval();
    try {
      const collectPromise = (collector as any).collect();

      await firstRowQueued;
      expect(intervals.pending).toHaveLength(1);
      intervals.fireNext();

      releaseSecondEvent();
      await collectPromise;
    } finally {
      intervals.restore();
    }

    // First event flushed by the interval callback, second by the final drain
    expect(mockDb.insertedRows).toHaveLength(2);
    expect(mockDb.insertedRows[0][0].containerName).toBe('plex');
    expect(mockDb.insertedRows[1][0].containerName).toBe('sonarr');
  });

  it('tries the name of one container only during an outage, so the stats of the others do not wait behind it', async () => {
    const events = ['a', 'b', 'c'].map((containerId) => ({ ...sampleAgentEvent, containerId }));
    const collector = new AgentStatsCollector(
      mockDb.db as DatabaseClient, defaultConfig as WorkerConfig, sampleHost, async () => 'test-token', abortController, fixedStream(events),
    );
    mockDb.patchRepository(collector);
    const upsert = mock(() => Promise.reject(Object.assign(new Error('away'), { code: 'ECONNREFUSED' })));
    collector['entityMetadataRepository'].upsertEntityMetadataBatch = upsert;
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const infoSpy = spyOn(console, 'info').mockImplementation(() => {});

    await collector['collect']();

    expect(upsert).toHaveBeenCalledTimes(1);
    expect(mockDb.insertedRows.flat()).toHaveLength(3);
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it('writes one batch at a time, and the last one before the cycle ends', async () => {
    const stream = Promise.withResolvers<undefined>();
    const collector = new AgentStatsCollector(
      mockDb.db as DatabaseClient, defaultConfig as WorkerConfig, sampleHost, async () => 'test-token', abortController,
      (async function* () {
        yield sampleAgentEvent;
        await stream.promise;
        yield sampleAgentEvent;
      }) as unknown as StreamConnector,
    );
    mockDb.patchRepository(collector);
    const writes: ReturnType<typeof Promise.withResolvers<undefined>>[] = [];
    collector['repository'].insertDockerStats = () => {
      const write = Promise.withResolvers<undefined>();
      writes.push(write);
      return write.promise;
    };
    const firstRowQueued = watchFirstPush(collector);
    const intervals = mockSetInterval();
    try {
      const cycle = collector['collect']();
      await firstRowQueued;
      const [interval] = intervals.pending;
      void intervals.fire(interval);
      collector['pendingRows'].push({} as NewDockerStat);
      void intervals.fire(interval);
      expect(writes).toHaveLength(1);

      stream.resolve(undefined);
      await waitForCondition(() => collector['pendingRows'].length === 2);
      expect(writes).toHaveLength(1);
      writes[0].resolve(undefined);
      await waitForCondition(() => writes.length === 2);
      writes[1].resolve(undefined);
      await cycle;
    } finally {
      intervals.restore();
    }
  });

  it('stops processing when abort signal fires', async () => {
    // Gates are pre-created so releasing one is safe even before the generator awaits it.
    const gates = Array.from({ length: 5 }, () => {
      let release: () => void = () => {};
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    });
    const streamConnector: StreamConnector = async function* () {
      for (let i = 0; i < 5; i++) {
        yield sampleAgentEvent;
        await gates[i].promise;
      }
    } as unknown as StreamConnector;

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    const firstRowQueued = watchFirstPush(collector);

    const collectPromise = (collector as any).collect();
    await firstRowQueued;

    // for-await loop checks signal.aborted before processing the next frame.
    abortController.abort(new DOMException('Shutdown', 'AbortError'));
    gates[0].release();

    // collect() should return once abort fires
    await collectPromise;

    // At least one row should have been inserted before abort
    expect(mockDb.insertedRows.length).toBeGreaterThanOrEqual(1);
  });
});

describe('AgentStatsCollector: reconnection', () => {
  let mockDb: ReturnType<typeof createMockDb>;
  let abortController: AbortController;
  let timers: TimerMock;

  beforeEach(() => {
    mockDb = createMockDb();
    abortController = new AbortController();
    timers = mockSetTimeout({ fireImmediately: true });
  });

  afterEach(() => {
    timers.restore();
  });

  it('run() reconnects after stream error with backoff', async () => {
    let callCount = 0;
    const streamConnector: StreamConnector = async () => {
      callCount++;
      if (callCount === 1) {
        // First cycle: the stream errors immediately after one event.
        return (async function* () {
          yield sampleAgentEvent;
          throw new Error('Connection reset');
        })();
      }
      // Second call: abort to end the test
      abortController.abort(new DOMException('Shutdown', 'AbortError'));
      return (async function* () {})();
    };

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    // run() drives the reconnection loop via BaseCollector
    await collector.run();

    // Should have been called at least twice (initial + reconnect)
    expect(callCount).toBeGreaterThanOrEqual(2);
    // error #1 backoff: baseMs 500 * 2^1
    expect(timers.delays).toEqual([1000]);
  });

  it('run() reconnects after a connect failure with backoff', async () => {
    let callCount = 0;
    const streamConnector: StreamConnector = async () => {
      callCount++;
      if (callCount <= 2) {
        throw new Error('Agent returned 503: Service Unavailable');
      }
      // Third call: abort
      abortController.abort(new DOMException('Shutdown', 'AbortError'));
      return (async function* () {})();
    };

    const collector = new AgentStatsCollector(
      mockDb.db, defaultConfig, sampleHost, async () => 'test-token', abortController, streamConnector,
    );
    mockDb.patchRepository(collector);

    await collector.run();

    // BaseCollector handles the exponential backoff and retries
    expect(callCount).toBeGreaterThanOrEqual(3);
    // two error backoffs: baseMs 500 * 2^1 then 2^2
    expect(timers.delays).toEqual([1000, 2000]);
  });
});
