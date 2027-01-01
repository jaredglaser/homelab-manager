import { afterEach, beforeEach, describe, expect, test, mock, beforeAll, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import type Dockerode from 'dockerode';
import { handleStatsStream, computeMetrics, type StatsStreamOptions } from '../routes/stats';
import { ZERO_TIMESTAMP, type BroadcasterEvent, type MinimalContainerInfo } from '../lib/docker-events-broadcaster';
import { zAgentStatsEvent, type AgentStatsEvent } from '../types/protocol';
import { parseDataFrames, readUntil } from '../lib/test/sse-test-utils';
import { waitForCondition } from '../lib/test/wait-for-condition';

beforeAll(() => {
  console.error = mock(() => {});
});

function makeStatsJson(overrides?: {
  cpuTotal?: number;
  preCpuTotal?: number;
  systemCpu?: number;
  preSystemCpu?: number;
  onlineCpus?: number;
  memUsage?: number;
  memLimit?: number;
  rxBytes?: number;
  txBytes?: number;
  blkioRead?: number;
  blkioWrite?: number;
  read?: string;
  networks?: Record<string, unknown> | null;
  blkioStats?: Record<string, unknown> | null;
}) {
  const o = overrides ?? {};
  const base: Record<string, unknown> = {
    read: o.read ?? '2026-03-29T12:00:00.000000000Z',
    cpu_stats: {
      cpu_usage: { total_usage: o.cpuTotal ?? 2000 },
      system_cpu_usage: o.systemCpu ?? 20000,
      online_cpus: o.onlineCpus ?? 2,
    },
    precpu_stats: {
      cpu_usage: { total_usage: o.preCpuTotal ?? 1000 },
      system_cpu_usage: o.preSystemCpu ?? 10000,
    },
    memory_stats: {
      usage: o.memUsage ?? 256 * 1024 * 1024,
      limit: o.memLimit ?? 1024 * 1024 * 1024,
    },
  };

  // Allow explicit null to omit networks entirely
  if (o.networks === null) {
    // no networks key
  } else {
    base.networks = o.networks ?? { eth0: { rx_bytes: o.rxBytes ?? 1000, tx_bytes: o.txBytes ?? 500 } };
  }

  // Allow explicit null to omit blkio_stats entirely
  if (o.blkioStats === null) {
    // no blkio_stats key
  } else {
    base.blkio_stats = o.blkioStats ?? {
      io_service_bytes_recursive: [
        { op: 'Read', value: o.blkioRead ?? 4096 },
        { op: 'Write', value: o.blkioWrite ?? 2048 },
      ],
    };
  }

  return JSON.stringify(base);
}

/** The stats stream without Docker's container events, unless a test passes its own `subscribe`. */
function openStatsStream(docker: unknown, request: Request, options: StatsStreamOptions = {}): Response {
  return handleStatsStream(docker as Dockerode, request, { subscribe: () => Promise.resolve(() => {}), ...options });
}

/** Parse a flat AgentStatsEvent from SSE text. */
function parseStatsEvent(text: string): AgentStatsEvent {
  const dataEvent = text.split('\n\n').filter(Boolean).find(e => e.includes('"containerId"'));
  if (!dataEvent) throw new Error('No containerId event found in SSE text');
  return zAgentStatsEvent.parse(JSON.parse(dataEvent.replace(/^data:\s*/, '')));
}

describe('computeMetrics (unit)', () => {
  test('computes CPU percent from delta / system delta * online CPUs * 100', () => {
    const stats = JSON.parse(makeStatsJson({ cpuTotal: 3000, preCpuTotal: 1000, systemCpu: 20000, preSystemCpu: 10000, onlineCpus: 4 }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    // cpuDelta=2000, systemDelta=10000 → (2000/10000)*4*100 = 80
    expect(result!.cpuPercent).toBe(80);
  });

  test('returns 0 CPU when system delta is 0', () => {
    const stats = JSON.parse(makeStatsJson({ systemCpu: 10000, preSystemCpu: 10000 }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    expect(result!.cpuPercent).toBe(0);
  });

  test('returns 0 CPU when the container restarted and counts its CPU time from zero again', () => {
    const stats = JSON.parse(makeStatsJson({ cpuTotal: 500, preCpuTotal: 9000, systemCpu: 20000, preSystemCpu: 10000 })) as Record<string, unknown>;
    expect(computeMetrics('c1', 'test', 'img', stats, new Map())!.cpuPercent).toBe(0);
  });

  test('computes memory usage and percent', () => {
    const stats = JSON.parse(makeStatsJson({ memUsage: 512 * 1024 * 1024, memLimit: 1024 * 1024 * 1024 }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    expect(result!.memoryUsage).toBe(512 * 1024 * 1024);
    expect(result!.memoryLimit).toBe(1024 * 1024 * 1024);
    expect(result!.memoryPercent).toBe(50);
  });

  test('returns 0 memory percent when limit is 0', () => {
    const stats = JSON.parse(makeStatsJson({ memUsage: 100, memLimit: 0 }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    expect(result!.memoryPercent).toBe(0);
  });

  test('emits 0 rates on first frame', () => {
    const stats = JSON.parse(makeStatsJson({ rxBytes: 5000, txBytes: 3000 }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    expect(result!.networkRxBytesPerSec).toBe(0);
    expect(result!.networkTxBytesPerSec).toBe(0);
    expect(result!.blockReadBytesPerSec).toBe(0);
    expect(result!.blockWriteBytesPerSec).toBe(0);
  });

  test('computes correct rates on second frame', () => {
    const prevFrames = new Map();
    const frame1 = JSON.parse(makeStatsJson({
      rxBytes: 1000, txBytes: 500, blkioRead: 4096, blkioWrite: 2048,
      read: '2026-03-29T12:00:00.000000000Z',
    }));
    computeMetrics('c1', 'test', 'img', frame1, prevFrames);

    const frame2 = JSON.parse(makeStatsJson({
      rxBytes: 3000, txBytes: 1500, blkioRead: 8192, blkioWrite: 4096,
      read: '2026-03-29T12:00:02.000000000Z',
    }));
    const result = computeMetrics('c1', 'test', 'img', frame2, prevFrames);

    // 2 second delta: (3000-1000)/2 = 1000, (1500-500)/2 = 500
    expect(result!.networkRxBytesPerSec).toBe(1000);
    expect(result!.networkTxBytesPerSec).toBe(500);
    // (8192-4096)/2 = 2048, (4096-2048)/2 = 1024
    expect(result!.blockReadBytesPerSec).toBe(2048);
    expect(result!.blockWriteBytesPerSec).toBe(1024);
  });

  test('handles missing networks and blkio_stats gracefully', () => {
    const stats = JSON.parse(makeStatsJson({ networks: null, blkioStats: null }));
    expect(computeMetrics('c1', 'test', 'img', stats, new Map())).toMatchObject({
      networkRxBytesPerSec: 0,
      networkTxBytesPerSec: 0,
      blockReadBytesPerSec: 0,
      blockWriteBytesPerSec: 0,
    });
  });

  test('uses stats.read as timestamp', () => {
    const ts = '2026-03-29T15:30:00.000000000Z';
    const stats = JSON.parse(makeStatsJson({ read: ts }));
    const prevFrames = new Map();
    const result = computeMetrics('c1', 'test', 'img', stats, prevFrames);
    expect(result!.timestamp).toBe(ts);
  });

  test('keeps the cgroup v1 "no memory limit" and a nanosecond timestamp inside the contract', () => {
    const stats = JSON.parse(makeStatsJson({ memLimit: Number('9223372036854771712'), read: '2026-03-29T12:00:00.123456789Z' }));
    const result = computeMetrics('c1', 'test', 'img', stats, new Map());
    expect(zAgentStatsEvent.parse(JSON.parse(JSON.stringify(result)))).toEqual(result!);
  });

  test('returns null for the zero-sentinel frame without touching prevFrames', () => {
    const stats = JSON.parse(makeStatsJson({ read: '0001-01-01T00:00:00Z' }));
    const prevFrames = new Map();
    expect(computeMetrics('c1', 'test', 'img', stats, prevFrames)).toBeNull();
    expect(prevFrames.has('c1')).toBe(false);
  });

  test('per-container previous frames are independent', () => {
    const prevFrames = new Map();
    const frame1a = JSON.parse(makeStatsJson({ rxBytes: 1000, read: '2026-03-29T12:00:00.000000000Z' }));
    const frame1b = JSON.parse(makeStatsJson({ rxBytes: 5000, read: '2026-03-29T12:00:00.000000000Z' }));
    computeMetrics('c1', 'a', 'img', frame1a, prevFrames);
    computeMetrics('c2', 'b', 'img', frame1b, prevFrames);

    const frame2a = JSON.parse(makeStatsJson({ rxBytes: 3000, read: '2026-03-29T12:00:01.000000000Z' }));
    const frame2b = JSON.parse(makeStatsJson({ rxBytes: 9000, read: '2026-03-29T12:00:01.000000000Z' }));
    const resultA = computeMetrics('c1', 'a', 'img', frame2a, prevFrames);
    const resultB = computeMetrics('c2', 'b', 'img', frame2b, prevFrames);

    // c1: (3000-1000)/1 = 2000, c2: (9000-5000)/1 = 4000
    expect(resultA!.networkRxBytesPerSec).toBe(2000);
    expect(resultB!.networkRxBytesPerSec).toBe(4000);
  });
});

describe('handleStatsStream', () => {
  test('returns SSE response with correct headers and 200 status', () => {
    const mockDocker = { listContainers: mock(() => Promise.resolve([])) };
    const request = new Request('http://localhost/stats/stream');
    const response = openStatsStream(mockDocker, request);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Connection')).toBe('keep-alive');
  });

  test('streams flat computed stats as SSE events', async () => {
    const statsEmitter = new EventEmitter();

    const container = {
      Id: 'abc123def456',
      Names: ['/my-container'],
      Image: 'nginx:latest',
    };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    statsEmitter.emit('data', Buffer.from(makeStatsJson() + '\n'));

    const text = await readUntil(response, (s) => s.includes('"containerId"'));
    ac.abort();

    expect(text).toContain('data:');
    const parsed = parseStatsEvent(text);

    expect(parsed.containerId).toBe('abc123def456');
    expect(parsed.containerName).toBe('my-container');
    expect(parsed.image).toBe('nginx:latest');
    expect(text).not.toContain('"stats"');
  });

  test('drops zero-sentinel frames instead of emitting them', async () => {
    const statsEmitter = new EventEmitter();

    const container = {
      Id: 'abc123def456',
      Names: ['/my-container'],
      Image: 'nginx:latest',
    };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    statsEmitter.emit('data', Buffer.from(makeStatsJson({ read: '0001-01-01T00:00:00Z' }) + '\n'));
    statsEmitter.emit('data', Buffer.from(makeStatsJson({ read: '2026-03-29T12:00:05.000000000Z' }) + '\n'));

    const text = await readUntil(response, (s) => s.includes('"containerId"'));
    ac.abort();

    expect(parseStatsEvent(text).timestamp).toBe('2026-03-29T12:00:05.000000000Z');
  });

  test('closes stream and destroys Docker streams on abort', async () => {
    const statsEmitter = new EventEmitter();
    const destroySpy = mock(() => {});
    (statsEmitter as any).destroy = destroySpy;

    const container = {
      Id: 'abc123',
      Names: ['/test'],
      Image: 'test:latest',
    };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    statsEmitter.emit('data', Buffer.from(makeStatsJson() + '\n'));

    ac.abort();
    await waitForCondition(() => destroySpy.mock.calls.length > 0);

    expect(destroySpy).toHaveBeenCalledTimes(1);

    const reader = response.body!.getReader();
    let done = false;
    const deadline = Date.now() + 3000;
    while (!done && Date.now() < deadline) {
      const result = await reader.read();
      done = result.done;
    }
    expect(done).toBe(true);
  });

  test('emits error SSE event when listContainers throws', async () => {
    const mockDocker = {
      listContainers: mock(() => Promise.reject(new Error('Docker daemon unreachable'))),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    const text = await readUntil(response, (s) => s.includes('event: error'));
    ac.abort();

    expect(text).toContain('event: error');
    expect(text).toContain('"error":"Docker daemon unreachable"');
  });

  test('emits container-error when stats stream fails for one container', async () => {
    const goodEmitter = new EventEmitter();
    const container1 = { Id: 'good111', Names: ['/good'], Image: 'redis:latest' };
    const container2 = { Id: 'bad222', Names: ['/bad'], Image: 'broken:latest' };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container1, container2])),
      getContainer: mock((id: string) => ({
        stats: mock(() => {
          if (id === 'bad222') return Promise.reject(new Error('stats unavailable'));
          return Promise.resolve(goodEmitter);
        }),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => goodEmitter.listenerCount('data') > 0);

    goodEmitter.emit('data', Buffer.from(makeStatsJson() + '\n'));

    const text = await readUntil(response, (s) =>
      s.includes('container-error') && s.includes('"containerId":"good111"')
    );
    ac.abort();

    expect(text).toContain('"containerId":"good111"');
    expect(text).toContain('event: container-error');
    expect(text).toContain('"containerId":"bad222"');
    expect(text).toContain('"error":"stats unavailable"');
  });

  test('emits container-error SSE event when stats stream emits error', async () => {
    const statsEmitter = new EventEmitter();
    const container = { Id: 'err1', Names: ['/errtest'], Image: 'test:latest' };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    statsEmitter.emit('error', new Error('connection reset'));

    const text = await readUntil(response, (s) => s.includes('container-error'));
    ac.abort();

    expect(text).toContain('event: container-error');
    expect(text).toContain('"containerId":"err1"');
    expect(text).toContain('"error":"connection reset"');
  });

  test('cleans up container stream on end event', async () => {
    const statsEmitter = new EventEmitter();
    const destroySpy = mock(() => {});
    (statsEmitter as any).destroy = destroySpy;

    const container = { Id: 'end1', Names: ['/endtest'], Image: 'test:latest' };
    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    // Emit end; the stream should be cleaned up
    statsEmitter.emit('end');

    // Now abort; destroy should NOT be called since stream already ended and was removed
    ac.abort();

    expect(destroySpy).not.toHaveBeenCalled();
  });

  test('falls back to container ID when Names is empty', async () => {
    const statsEmitter = new EventEmitter();

    const container = {
      Id: 'noname123',
      Names: [],
      Image: 'test:latest',
    };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    statsEmitter.emit('data', Buffer.from(makeStatsJson() + '\n'));

    const text = await readUntil(response, (s) => s.includes('"containerId"'));
    ac.abort();

    const parsed = parseStatsEvent(text);
    expect(parsed.containerName).toBe('noname123');
  });

  test('skips malformed JSON frames without crashing', async () => {
    const statsEmitter = new EventEmitter();
    const container = { Id: 'json1', Names: ['/jsontest'], Image: 'test:latest' };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    // Send malformed JSON followed by valid JSON
    statsEmitter.emit('data', Buffer.from('not valid json\n' + makeStatsJson() + '\n'));

    const text = await readUntil(response, (s) => s.includes('"containerId"'));
    ac.abort();

    // The valid frame should still come through
    expect(text).toContain('"containerId":"json1"');
  });

  test('forwards multiple NDJSON frames from a single chunk', async () => {
    const statsEmitter = new EventEmitter();

    const container = { Id: 'multi1', Names: ['/multi'], Image: 'test:latest' };

    const mockDocker = {
      listContainers: mock(() => Promise.resolve([container])),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(statsEmitter)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request);

    await waitForCondition(() => statsEmitter.listenerCount('data') > 0);

    // Send two JSON frames in a single chunk
    const twoFrames = makeStatsJson() + '\n' + makeStatsJson() + '\n';
    statsEmitter.emit('data', Buffer.from(twoFrames));

    const text = await readUntil(response, (s) => {
      const matches = s.match(/data:/g);
      return (matches?.length ?? 0) >= 2;
    });
    ac.abort();

    const events = text.split('\n\n').filter(Boolean);
    expect(events.length).toBeGreaterThanOrEqual(2);
  });
});

const fastOptions: StatsStreamOptions = { refreshIntervalMs: 0, pollIntervalMs: 10 };

describe('handleStatsStream: container refresh', () => {
  test('detects new containers and opens streams for them', async () => {
    const container1 = { Id: 'c1', Names: ['/first'], Image: 'a:latest' };
    const container2 = { Id: 'c2', Names: ['/second'], Image: 'b:latest' };
    const emitter1 = new EventEmitter();
    const emitter2 = new EventEmitter();

    let callCount = 0;
    const mockDocker = {
      listContainers: mock(() => {
        callCount++;
        // First call returns 1 container, second returns 2
        return Promise.resolve(callCount <= 1 ? [container1] : [container1, container2]);
      }),
      getContainer: mock((id: string) => ({
        stats: mock(() => Promise.resolve(id === 'c1' ? emitter1 : emitter2)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request, fastOptions);

    await waitForCondition(() => emitter2.listenerCount('data') > 0);

    // Emit data from the new container
    emitter2.emit('data', Buffer.from(makeStatsJson() + '\n'));

    const text = await readUntil(response, (s) =>
      s.includes('event: containers') && s.includes('"c2"')
    );
    ac.abort();

    expect(text).toContain('event: containers');
    expect(text).toContain('"c2"');
  });

  test('destroys streams for removed containers and cleans up previous frames', async () => {
    const container1 = { Id: 'rm1', Names: ['/removeme'], Image: 'x:latest' };
    const emitter1 = new EventEmitter();
    const destroySpy = mock(() => {});
    (emitter1 as any).destroy = destroySpy;

    let callCount = 0;
    const mockDocker = {
      listContainers: mock(() => {
        callCount++;
        // First call returns container, second returns empty
        return Promise.resolve(callCount <= 1 ? [container1] : []);
      }),
      getContainer: mock(() => ({
        stats: mock(() => Promise.resolve(emitter1)),
      })),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request, fastOptions);

    await waitForCondition(() => emitter1.listenerCount('data') > 0);

    // Emit a stats frame so prevFrames has an entry for rm1
    emitter1.emit('data', Buffer.from(makeStatsJson() + '\n'));

    // Wait for refresh cycle to remove the container
    const text = await readUntil(response, (s) => {
      const containerEvents = s.match(/event: containers/g);
      return (containerEvents?.length ?? 0) >= 2;
    }, 2000);
    ac.abort();

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(text).toContain('event: containers');
  });

  test('closes stream after max consecutive refresh failures (circuit breaker)', async () => {
    let callCount = 0;
    const mockDocker = {
      listContainers: mock(() => {
        callCount++;
        if (callCount <= 1) return Promise.resolve([]);
        return Promise.reject(new Error('daemon gone'));
      }),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request, {
      ...fastOptions,
      maxConsecutiveFailures: 3,
    });

    const text = await readUntil(response, (s) => s.includes('event: error'), 5000);
    ac.abort();

    expect(text).toContain('event: error');
    expect(text).toContain('Docker daemon unreachable, stream closed');
    // Should have 3 refresh_failed events before the final error
    const refreshFailures = (text.match(/refresh_failed/g) || []).length;
    expect(refreshFailures).toBe(3);
  });

  test('emits refresh_failed event on container list error during refresh', async () => {
    let callCount = 0;
    const mockDocker = {
      listContainers: mock(() => {
        callCount++;
        if (callCount <= 1) return Promise.resolve([]);
        return Promise.reject(new Error('Docker daemon down'));
      }),
    };

    const ac = new AbortController();
    const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
    const response = openStatsStream(mockDocker, request, fastOptions);

    const text = await readUntil(response, (s) => s.includes('refresh_failed'), 2000);
    ac.abort();

    expect(text).toContain('event: container-error');
    expect(text).toContain('"type":"refresh_failed"');
    expect(text).toContain('"error":"Docker daemon down"');
  });

  test('emits a comment heartbeat when the host runs no containers', async () => {
    // With nothing running there are no stats frames at all, so the stream would
    // otherwise sit silent past Bun's 10s HTTP idleTimeout.
    const realSetInterval = globalThis.setInterval;
    const ticks: Array<{ cb: () => void; ms: number }> = [];
    globalThis.setInterval = mock((cb: () => void, ms: number) => {
      ticks.push({ cb, ms });
      return ticks.length as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;

    try {
      const mockDocker = { listContainers: mock(() => Promise.resolve([])) };
      const ac = new AbortController();
      const request = new Request('http://localhost/stats/stream', { signal: ac.signal });
      const response = openStatsStream(mockDocker, request, fastOptions);

      expect(ticks).toHaveLength(1);
      expect(ticks[0].ms).toBe(5000);

      ticks[0].cb();
      const text = await readUntil(response, (s) => s.split('\n\n').includes(':'));
      ac.abort();

      expect(text.split('\n\n')).toContain(':');
    } finally {
      globalThis.setInterval = realSetInterval;
    }
  });
});

describe('handleStatsStream: broken container streams', () => {
  const POLL_MS = 5_000;
  let clock: number;
  let nextPoll: PromiseWithResolvers<() => void>;
  let restoreTimers: () => void;
  let abort: AbortController;

  beforeEach(() => {
    clock = 1_000_000;
    nextPoll = Promise.withResolvers();
    abort = new AbortController();
    const now = spyOn(Date, 'now').mockImplementation(() => clock);
    const timeout = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void) => {
      nextPoll.resolve(callback);
      return 0;
    }) as unknown as typeof setTimeout);
    restoreTimers = () => {
      now.mockRestore();
      timeout.mockRestore();
    };
  });

  afterEach(() => {
    abort.abort();
    restoreTimers();
  });

  /** Lets the poll loop run once, five seconds later, and waits until it sleeps again. */
  async function poll(): Promise<void> {
    const wake = await nextPoll.promise;
    nextPoll = Promise.withResolvers();
    clock += POLL_MS;
    wake();
    await nextPoll.promise;
  }

  function startStream(openStats: () => Promise<EventEmitter>) {
    const docker = {
      listContainers: mock(() => Promise.resolve([{ Id: 'c1', Names: ['/web'], Image: 'web:1' }])),
      getContainer: () => ({ stats: openStats }),
    };
    const request = new Request('http://localhost/stats/stream', { signal: abort.signal });
    return { docker, response: openStatsStream(docker, request) };
  }

  function recordedStreams() {
    const opened: EventEmitter[] = [];
    const open = () => {
      const stream = new EventEmitter();
      opened.push(stream);
      return Promise.resolve(stream);
    };
    return { opened, open };
  }

  test('opens a broken stream again at the next poll and sends its stats', async () => {
    const { opened, open } = recordedStreams();
    const { response } = startStream(open);
    await poll();

    opened[0].emit('error', new Error('aborted'));
    await poll();
    expect(opened).toHaveLength(2);

    opened[1].emit('data', Buffer.from(makeStatsJson() + '\n'));
    restoreTimers();
    expect(await readUntil(response, (text) => text.includes('"containerName":"web"'))).toContain('"cpuPercent"');
  });

  test('keeps one stream when the broken one ends late', async () => {
    const { opened, open } = recordedStreams();
    startStream(open);
    await poll();
    opened[0].emit('error', new Error('aborted'));
    await poll();

    opened[0].emit('end');
    opened[0].emit('close');
    for (let i = 0; i < 15; i++) await poll();

    expect(opened).toHaveLength(2);
  });

  test('asks for one stream while Docker has not answered', async () => {
    const openStats = mock(() => new Promise<EventEmitter>(() => {}));
    const { docker } = startStream(openStats);
    for (let i = 0; i < 15; i++) await poll();

    expect(docker.listContainers).toHaveBeenCalledTimes(2);
    expect(openStats).toHaveBeenCalledTimes(1);
  });

  test('waits longer after each try while the stream keeps breaking', async () => {
    const { opened, open } = recordedStreams();
    startStream(open);
    await poll();

    const triedAt: number[] = [];
    const start = clock;
    for (let i = 0; i < 40; i++) {
      const before = opened.length;
      opened.at(-1)?.emit('error', new Error('connect ECONNREFUSED'));
      await poll();
      if (opened.length > before) triedAt.push((clock - start) / 1000);
    }

    expect(triedAt).toEqual([5, 15, 35, 75, 135, 195]);
  });

  test('opens the stream of a working container again at the next poll while another one always fails', async () => {
    const opened: EventEmitter[] = [];
    const docker = {
      listContainers: () => Promise.resolve([
        { Id: 'good', Names: ['/good'], Image: 'web:1' },
        { Id: 'bad', Names: ['/bad'], Image: 'web:1' },
      ]),
      getContainer: (id: string) => ({
        stats: () => {
          if (id === 'bad') return Promise.reject(new Error('(HTTP code 500) server error'));
          const stream = new EventEmitter();
          opened.push(stream);
          return Promise.resolve(stream);
        },
      }),
    };
    const request = new Request('http://localhost/stats/stream', { signal: abort.signal });
    openStatsStream(docker, request);
    for (let i = 0; i < 40; i++) await poll();
    opened[0].emit('data', Buffer.from(makeStatsJson() + '\n'));

    opened[0].emit('error', new Error('aborted'));
    await poll();

    expect(opened).toHaveLength(2);
  });

  test('leaves out samples that have no earlier CPU sample, at the start and after a stop', async () => {
    const { opened, open } = recordedStreams();
    const { response } = startStream(open);
    await poll();

    const sample = (read: string) => makeStatsJson({ read });
    const sampleWithoutEarlierCpu = (read: string) =>
      JSON.stringify({ ...(JSON.parse(sample(read)) as Record<string, unknown>), precpu_stats: { cpu_usage: { total_usage: 0 } } });
    const frames = [
      sampleWithoutEarlierCpu('2026-03-29T12:00:00Z'),
      sample('2026-03-29T12:00:01Z'),
      sampleWithoutEarlierCpu(ZERO_TIMESTAMP),
      sampleWithoutEarlierCpu('2026-03-29T12:00:03Z'),
      sample('2026-03-29T12:00:04Z'),
    ];
    opened[0].emit('data', Buffer.from(frames.map((frame) => `${frame}\n`).join('')));
    restoreTimers();

    const events = parseDataFrames(await readUntil(response, (text) => text.includes('12:00:04Z')));
    expect(events.map((event) => zAgentStatsEvent.parse(event).timestamp)).toEqual(['2026-03-29T12:00:01Z', '2026-03-29T12:00:04Z']);
  });
});

describe('handleStatsStream: started containers', () => {
  const web = { Id: 'web', Names: ['/web'], Image: 'web:1' };
  const db = { Id: 'db', Names: ['/db'], Image: 'db:1' };
  let abort: AbortController;

  beforeEach(() => {
    abort = new AbortController();
  });

  afterEach(() => abort.abort());

  function upsert(container: typeof web, state: string): BroadcasterEvent {
    return { op: 'upsert', container: { ...container, State: state } as MinimalContainerInfo };
  }

  /** The waits of the running agent, so within a test only a container event can lead to a refresh. */
  async function startStream(running: typeof web[]) {
    const host = { running };
    const open = new Map<string, number>();
    let send: (event: BroadcasterEvent) => void = () => {};
    const unsubscribe = mock(() => {});
    const listContainers = mock(() => Promise.resolve(host.running));
    const openStats = mock((id: string) => {
      open.set(id, (open.get(id) ?? 0) + 1);
      const destroy = () => open.set(id, open.get(id)! - 1);
      return Promise.resolve(Object.assign(new EventEmitter(), { destroy }));
    });
    const docker = { listContainers, getContainer: (id: string) => ({ stats: () => openStats(id) }) };
    const request = new Request('http://localhost/stats/stream', { signal: abort.signal });
    openStatsStream(docker, request, {
      subscribe: (_docker, callback) => {
        send = callback;
        return Promise.resolve(unsubscribe);
      },
    });
    await waitForCondition(() => openStats.mock.calls.length === running.length);
    return { host, open, listContainers, openStats, unsubscribe, send: (event: BroadcasterEvent) => send(event) };
  }

  test('opens the stream of a container as soon as Docker reports its start', async () => {
    const { host, openStats, send } = await startStream([web]);

    host.running = [web, db];
    send(upsert(db, 'running'));

    await waitForCondition(() => openStats.mock.calls.length === 2);
    expect(openStats.mock.calls).toEqual([['web'], ['db']]);
  });

  test('looks for containers that started while the event feed was away', async () => {
    const { host, openStats, send } = await startStream([web]);

    host.running = [web, db];
    send({ op: 'init', containers: [] });

    await waitForCondition(() => openStats.mock.calls.length === 2);
  });

  test('opens a stream again when the container started while a list without it was read', async () => {
    const { host, open, openStats, listContainers, send } = await startStream([web]);
    const listWithoutWeb = Promise.withResolvers<typeof web[]>();
    listContainers.mockImplementationOnce(() => listWithoutWeb.promise);
    send(upsert(db, 'running'));
    await waitForCondition(() => listContainers.mock.calls.length === 2);

    send(upsert(web, 'running'));
    host.running = [web, db];
    listWithoutWeb.resolve([db]);

    await waitForCondition(() => openStats.mock.calls.length === 3);
    expect(Object.fromEntries(open)).toEqual({ web: 1, db: 1 });
  });

  test('keeps one stream while a container restarts several times', async () => {
    const { open, openStats, listContainers, send } = await startStream([web]);

    for (let restart = 1; restart <= 5; restart++) {
      send(upsert(web, 'exited'));
      send(upsert(web, 'running'));
      await waitForCondition(() => listContainers.mock.calls.length === 1 + restart);
    }

    expect(openStats).toHaveBeenCalledTimes(1);
    expect(open.get('web')).toBe(1);
  });

  test('reads the list once more, not once per start, for starts that come while it is read', async () => {
    const { listContainers, send } = await startStream([web]);
    const slowList = Promise.withResolvers<typeof web[]>();
    listContainers.mockImplementationOnce(() => slowList.promise);
    send(upsert(db, 'running'));
    await waitForCondition(() => listContainers.mock.calls.length === 2);

    for (let i = 0; i < 20; i++) send(upsert(db, 'running'));
    slowList.resolve([web, db]);
    await waitForCondition(() => listContainers.mock.calls.length === 3);
    send(upsert(db, 'running'));
    await waitForCondition(() => listContainers.mock.calls.length > 3);

    expect(listContainers).toHaveBeenCalledTimes(4);
  });

  test('stops listening to container events when the client disconnects', async () => {
    const { unsubscribe } = await startStream([web]);

    abort.abort();

    await waitForCondition(() => unsubscribe.mock.calls.length === 1);
  });
});
