import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { QUERY_TIME_LIMIT_MS } from '@/lib/database/query-time-limit';
import type { NewZFSStat } from '@/lib/database/repositories/stats-repository';
import { createZfsNodeSchema } from '@/data/zfs/schemas';
import type { ZfsNodeFailure } from '@/lib/zfs/node-state';
import { DISPATCH_EXIT_TIMEOUT } from '@/lib/zfs/node-setup-script';
import { MAX_EXEC_OUTPUT_BYTES, ZfsSshError } from '@/lib/zfs/ssh-transport';
import { EMPTY_STATUS, FakeZfsTransport, ManualTicker } from '@/lib/test/fake-zfs-ssh';
import { mockSetTimeout, type CapturedTimer, type TimerMock } from '@/lib/test/mock-timers';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import {
  ZFS_HEALTHY_SESSION_MS,
  ZFS_SAMPLE_TIMEOUT_MS,
  ZFS_SLOW_RETRY_MS,
  ZfsNodeCollector,
  hasRates,
} from '../zfs-node-collector';

function statusOf(...pools: string[]): string {
  return JSON.stringify({
    pools: Object.fromEntries(pools.map((pool) => [pool, { name: pool, state: 'ONLINE', vdevs: { [pool]: { name: pool, alloc_space: 100, total_space: 1000, vdevs: {} } } }])),
  });
}

const TANK_STATUS = statusOf('tank');
const OK = (stdout: string) => ({ code: 0, stdout, stderr: '' });

function poolLine(pool: string, seconds: number, readOps: number): string {
  return `zpool_stats,name=${pool},state=ONLINE,vdev=root alloc=100u,free=900u,size=1000u,read_bytes=${readOps * 4096}u,read_errors=0u,read_ops=${readOps}u,write_bytes=0u,write_errors=0u,write_ops=0u,checksum_errors=0u,fragmentation=0u ${BigInt(seconds) * 1_000_000_000n}\n`;
}

const NODE = {
  id: 7,
  name: 'pve1',
  address: 'pve1.lan',
  port: 22,
  username: 'hlm',
  privateKey: 'private',
  hostKeyFingerprint: 'SHA256:node-key',
};

function harness(transport: FakeZfsTransport, node = NODE, insertTakesMs = 0, insertFails: () => boolean = () => false) {
  const ticker = new ManualTicker();
  const samples: NewZFSStat[][] = [];
  const insertedAt: number[] = [];
  const failures: [ZfsNodeFailure, string | null | undefined][] = [];
  const successes: (Date | null)[] = [];
  const ratedWhileFailed: Date[] = [];
  let failureWaiter: (() => void) | null = null;
  const nextFailure = () => new Promise<void>((resolve) => {
    failureWaiter = resolve;
  });
  const controller = new AbortController();
  const collector = new ZfsNodeCollector(
    node,
    {
      transport,
      states: {
        recordFailure: async (_id, state, fingerprint) => {
          failures.push([state, fingerprint]);
          failureWaiter?.();
        },
        recordSuccess: async (_id, at) => {
          successes.push(at);
        },
        recordRatedSample: (_id, at) => {
          ratedWhileFailed.push(at);
          return Promise.resolve();
        },
      },
      insertRows: async (rows) => {
        if (insertFails()) throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
        samples.push(rows);
        insertedAt.push(ticker.clock);
        ticker.clock += insertTakesMs;
      },
      now: ticker.now,
      tick: ticker.tick,
    },
    controller,
  );
  const step = async () => {
    await waitForCondition(() => ticker.waiting, { message: 'collector never waited for the next sample' });
    ticker.release();
  };
  const steps = async (count: number) => {
    for (let i = 0; i < count; i++) await step();
  };
  return { ticker, samples, insertedAt, failures, successes, ratedWhileFailed, controller, collector, step, steps, nextFailure };
}

function pool(rows: NewZFSStat[], name = 'tank'): NewZFSStat | undefined {
  return rows.find((row) => row.entityType === 'pool' && row.pool === name);
}

/** Captures the next backoff wait without firing it, then puts the real timers back so the test can keep stepping. */
async function captureBackoff(trigger: () => void): Promise<CapturedTimer> {
  let resolveTimer: (timer: CapturedTimer) => void = () => {};
  const scheduled = new Promise<CapturedTimer>((resolve) => {
    resolveTimer = resolve;
  });
  const mock: TimerMock = mockSetTimeout({ leaveRealMs: QUERY_TIME_LIMIT_MS, onSchedule: (timer) => resolveTimer(timer) });
  try {
    trigger();
    return await scheduled;
  } finally {
    mock.restore();
  }
}

describe('ZfsNodeCollector', () => {
  let timers: TimerMock | null = null;
  afterEach(() => {
    timers?.restore();
    timers = null;
  });

  test('asks zpool_influxdb once a second and writes rates at the worker\'s clock, leaving the first sample blank', async () => {
    let ops = 0;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, (ops += 10)) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    expect(pool(h.samples[0])?.readOpsPerSec).toBeNull();
    expect(pool(h.samples[1])).toMatchObject({ host: 'pve1', entity: 'tank', readOpsPerSec: 10, readBytesPerSec: 40960 });
    expect(h.samples.map((rows) => [...new Set(rows.map((row) => row.time.getTime()))])).toEqual(h.insertedAt.map((at) => [at]));
    expect(transport.sessions).toHaveLength(1);
    expect(h.successes.length).toBeGreaterThanOrEqual(1);
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('connects to an IPv6 node by the address the schema stored, without brackets', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => poolLine('tank', 1, 10) });
    const h = harness(transport, { ...NODE, address: createZfsNodeSchema.parse({ name: 'pve1', address: '[fd00::5]' }).address });
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions.length === 1);
    h.controller.abort();
    await run;
    expect(transport.attempts.map((attempt) => attempt.target.host)).toEqual(['fd00::5']);
  });

  test('logs a database outage once while it lasts and once when writing works again', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    const infos = spyOn(console, 'info').mockImplementation(() => {});
    try {
      let failing = true;
      let ops = 0;
      const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, (ops += 10)) });
      const h = harness(transport, NODE, 0, () => failing);
      const run = h.collector.run();
      await waitForCondition(() => transport.sessions[0]?.influxRuns === 1);
      await h.steps(4);
      await waitForCondition(() => transport.sessions[0].influxRuns >= 4);
      failing = false;
      await h.steps(2);
      await waitForCondition(() => h.samples.length >= 1);
      h.controller.abort();
      await run;
      expect(errors.mock.calls).toEqual([['[ZfsNodeCollector(pve1)] The database does not answer, so new data is lost until it is back: connect ECONNREFUSED 127.0.0.1:5432']]);
      expect(infos.mock.calls).toEqual([['[ZfsNodeCollector(pve1)] The database answers again']]);
    } finally {
      errors.mockRestore();
      infos.mockRestore();
    }
  });

  test('records every sample with rates as the last success, at the sample\'s own time, and reaches ok on the blank first one without moving it', async () => {
    let ops = 0;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, (ops += 10)) });
    const h = harness(transport, NODE, 250);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 3 && h.successes.length >= 3);
    h.controller.abort();
    await run;

    expect(h.successes[0]).toBeNull();
    expect(h.successes.slice(1, 3).map((at) => at?.getTime())).toEqual(h.samples.slice(1, 3).map((rows) => rows[0].time.getTime()));
  });

  test('leaves a sample blank, never negative, when counters go backwards after an export and import', async () => {
    const counters = [100, 200, 5, 15];
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => (request < counters.length ? poolLine('tank', request + 1, counters[request]) : null),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(5);
    await waitForCondition(() => h.samples.length >= 4);
    h.controller.abort();
    await run;

    expect(h.samples.map((rows) => pool(rows)?.readOpsPerSec)).toEqual([null, 100, null, 10]);
  });

  test('starts every session blank, so a worker restart never compares against old counters', async () => {
    let runs = 0;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => poolLine('tank', ++runs, 1000 + runs * 10) });
    const first = harness(transport);
    const firstRun = first.collector.run();
    await first.steps(2);
    await waitForCondition(() => first.samples.length >= 1);
    first.controller.abort();
    await firstRun;

    const restarted = harness(transport);
    const run = restarted.collector.run();
    await restarted.steps(2);
    await waitForCondition(() => restarted.samples.length >= 1);
    restarted.controller.abort();
    await run;

    expect(pool(restarted.samples[0])?.readOpsPerSec).toBeNull();
  });

  test('starts a reconnected session blank, never comparing against the dropped session\'s counters', async () => {
    let runs = 0;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => poolLine('tank', ++runs, 1000 + runs * 10) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 2);
    expect(pool(h.samples[1])?.readOpsPerSec).toBe(10);
    const before = h.samples.length;

    const retry = await captureBackoff(() => transport.sessions[0].close());
    void retry.fn();
    await waitForCondition(() => transport.sessions.length === 2);
    await h.steps(2);
    await waitForCondition(() => h.samples.length > before);
    h.controller.abort();
    await run;

    expect(pool(h.samples[before])?.readOpsPerSec).toBeNull();
  });

  test('reconnects with a growing backoff while the node is unreachable', async () => {
    const transport = new FakeZfsTransport({ connectError: new ZfsSshError('unreachable', 'connect ECONNREFUSED') });
    const scheduled: number[] = [];
    let onBackoff: (() => void) | null = null;
    timers = mockSetTimeout({
      leaveRealMs: QUERY_TIME_LIMIT_MS,
      onSchedule: (timer) => {
        scheduled.push(timer.delayMs);
        onBackoff?.();
      },
    });
    const h = harness(transport);
    const nextBackoff = () => new Promise<void>((resolve) => {
      onBackoff = resolve;
    });

    let waiting = nextBackoff();
    const run = h.collector.run();
    for (let attempt = 0; attempt < 3; attempt++) {
      await waiting;
      waiting = nextBackoff();
      timers.fireNext();
    }
    await waiting;
    h.controller.abort();
    await run;

    expect(scheduled.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
    expect(transport.attempts).toHaveLength(4);
    expect(h.failures.every(([state]) => state === 'unreachable')).toBe(true);
  });

  test('keeps the backoff growing for a node that drops within a minute, and resets it after a healthy minute', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    const delays: number[] = [];
    for (const stepsUp of [3, 3, ZFS_HEALTHY_SESSION_MS / 1000 + 1]) {
      await h.steps(stepsUp);
      const session = transport.sessions.at(-1)!;
      const timer = await captureBackoff(() => session.close());
      delays.push(timer.delayMs);
      void timer.fn();
      await waitForCondition(() => transport.sessions.length > delays.length);
    }
    h.controller.abort();
    await run;

    expect(delays).toEqual([1000, 2000, 1000]);
  });

  test('reads nothing with a changed host key, retries slowly, and collects again once the real key is back', async () => {
    const transport = new FakeZfsTransport({ fingerprint: 'SHA256:other-machine', status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request) });
    const h = harness(transport);
    const failed = h.nextFailure();
    const backoff = captureBackoff(() => void h.collector.run());
    const run = (async () => {
      const timer = await backoff;
      return timer;
    })();
    await failed;
    const timer = await run;

    expect(h.failures).toEqual([['host_key_changed', 'SHA256:other-machine']]);
    expect(timer.delayMs).toBe(ZFS_SLOW_RETRY_MS);
    expect(transport.sessions).toHaveLength(0);
    expect(h.samples).toHaveLength(0);

    transport.behaviour.fingerprint = 'SHA256:node-key';
    h.collector.wake();
    await h.steps(2);
    await waitForCondition(() => h.samples.length >= 1);
    expect(h.successes.length).toBeGreaterThanOrEqual(1);
    h.controller.abort();
  });

  test('treats a pinned node that now offers no ed25519 key as a changed key, never as one to regenerate', async () => {
    const transport = new FakeZfsTransport({ keyType: 'ssh-rsa', fingerprint: 'SHA256:rsa-impostor' });
    const h = harness(transport);
    const failed = h.nextFailure();
    const timer = await captureBackoff(() => void h.collector.run());
    await failed;
    expect(h.failures).toEqual([['host_key_changed', 'SHA256:rsa-impostor']]);
    expect(timer.delayMs).toBe(ZFS_SLOW_RETRY_MS);
    expect(transport.sessions).toHaveLength(0);
    h.controller.abort();
  });

  test('stops reading at the next connect when the host key changes mid-session, writing nothing after it', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request * 10) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(2);
    await waitForCondition(() => h.samples.length >= 1);
    const written = h.samples.length;

    transport.behaviour.fingerprint = 'SHA256:impostor';
    const quickRetry = await captureBackoff(() => transport.sessions[0].close());
    const slowRetry = await captureBackoff(() => void quickRetry.fn());

    expect(slowRetry.delayMs).toBe(ZFS_SLOW_RETRY_MS);
    expect(h.failures.at(-1)).toEqual(['host_key_changed', 'SHA256:impostor']);
    expect(transport.sessions).toHaveLength(1);
    expect(h.samples).toHaveLength(written);
    h.controller.abort();
    await run;
  });

  test('keeps sampling through a hung zpool status, never starts a second one, and clears the notice when it answers', async () => {
    const transport = new FakeZfsTransport({ status: 'hang', influx: (request) => poolLine('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));
    const session = transport.sessions[0];
    const successesWhileHung = h.successes.length;
    const samplesWhileHung = h.samples.length;
    await h.steps(3);
    await waitForCondition(() => h.ratedWhileFailed.at(-1)?.getTime() === h.samples.at(-1)?.[0].time.getTime());

    expect(session.statusCalls).toBe(1);
    expect(session.closed).toBe(false);
    expect(h.samples.length).toBeGreaterThan(samplesWhileHung);
    expect(h.successes.length).toBe(successesWhileHung);
    expect(h.failures.map(([state]) => state)).toEqual(['timeout']);
    const hungTimes = h.samples.slice(samplesWhileHung).map((rows) => rows[0].time.getTime());
    expect(h.ratedWhileFailed.length).toBeGreaterThan(0);
    expect(h.ratedWhileFailed.slice(-hungTimes.length).map((at) => at.getTime())).toEqual(hungTimes);

    session.releaseStatus(OK(TANK_STATUS));
    await h.steps(2);
    await waitForCondition(() => h.successes.length > successesWhileHung);
    h.controller.abort();
    await run;
  });

  test('runs one zpool_influxdb at a time on a blocked pool, writes nothing meanwhile, and writes the late answer', async () => {
    let blocked = true;
    const transport = new FakeZfsTransport({ status: 'hang', influx: (run) => (blocked ? null : poolLine('tank', run + 1, run)) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3 * (ZFS_SAMPLE_TIMEOUT_MS / 1000) + 2);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));
    const session = transport.sessions[0];

    expect(session.influxRuns).toBe(1);
    expect(session.statusCalls).toBe(1);
    expect(session.peakHungChannels).toBe(2);
    expect(session.livenessChecks).toBe(3);
    expect(session.closed).toBe(false);
    expect(h.samples).toHaveLength(0);

    blocked = false;
    session.releaseInflux(poolLine('tank', 1, 0));
    session.releaseStatus(OK(TANK_STATUS));
    await h.steps(3);
    await waitForCondition(() => h.successes.length >= 1);
    expect(pool(h.samples[0])?.readErrors).toBe('0');
    expect(session.influxRuns).toBeGreaterThan(1);
    expect(session.closed).toBe(false);
    expect(h.failures.map(([state]) => state)).toEqual(['timeout']);
    h.controller.abort();
    await run;
  });

  test('records the notice again for a second hang after the node recovered in the same session', async () => {
    let blocked = true;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (run) => (blocked ? null : poolLine('tank', run + 1, run)) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.length === 1);
    const session = transport.sessions[0];

    blocked = false;
    session.releaseInflux(poolLine('tank', 1, 0));
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);

    blocked = true;
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.length === 2);
    h.controller.abort();
    await run;

    expect(h.failures.map(([state]) => state)).toEqual(['timeout', 'timeout']);
    expect(transport.sessions).toHaveLength(1);
  });

  test('records the notice again when a new session hangs like the one before it', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => null });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.length === 1);

    const retry = await captureBackoff(() => transport.sessions[0].close());
    void retry.fn();
    await waitForCondition(() => transport.sessions.length === 2);
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.length === 3);
    h.controller.abort();
    await run;

    expect(h.failures.map(([state]) => state)).toEqual(['timeout', 'unreachable', 'timeout']);
  });

  test('records only unreachable when the connection drops while the liveness check answers', async () => {
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: () => null,
      responsive: (session) => {
        session.dropBeforeChannels();
        return true;
      },
    });
    timers = mockSetTimeout({ leaveRealMs: QUERY_TIME_LIMIT_MS });
    const h = harness(transport);
    const failed = h.nextFailure();
    const run = h.collector.run();
    timers.restore();
    timers = null;
    for (let i = 0; i < ZFS_SAMPLE_TIMEOUT_MS / 1000 + 1 && h.failures.length === 0; i++) await h.step();
    await failed;
    h.controller.abort();
    await run;

    expect(h.failures).toEqual([['unreachable', null]]);
  });

  test('keeps an answer that arrives while the liveness check runs, and shows no notice for it', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => null });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions.length === 1);
    const session = transport.sessions[0];
    const probe: { answer: ((alive: boolean) => void) | null } = { answer: null };
    session.isResponsive = () => new Promise((resolve) => {
      probe.answer = resolve;
    });
    while (probe.answer === null) await h.step();

    session.releaseInflux(poolLine('tank', 1, 0));
    probe.answer(true);
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    expect(h.failures).toHaveLength(0);
    expect(session.closed).toBe(false);
    h.controller.abort();
    await run;
  });

  test('tells a dead connection from a hung pool: no answer to the liveness check is unreachable', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => null, responsive: false });
    timers = mockSetTimeout({ leaveRealMs: QUERY_TIME_LIMIT_MS });
    const h = harness(transport);
    const failed = h.nextFailure();
    const run = h.collector.run();
    timers.restore();
    timers = null;
    for (let i = 0; i < ZFS_SAMPLE_TIMEOUT_MS / 1000 + 1 && h.failures.length === 0; i++) await h.step();
    await failed;
    h.controller.abort();
    await run;

    expect(h.failures[0]).toEqual(['unreachable', null]);
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('keeps another node updating while one node hangs', async () => {
    const hung = harness(new FakeZfsTransport({ status: 'hang', influx: () => null }));
    const healthy = harness(
      new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request) }),
      { ...NODE, id: 8, name: 'pve2' },
    );
    const runs = [hung.collector.run(), healthy.collector.run()];
    for (let i = 0; i < ZFS_SAMPLE_TIMEOUT_MS / 1000 + 1; i++) {
      await Promise.all([hung.step(), healthy.step()]);
    }
    await waitForCondition(() => hung.failures.some(([state]) => state === 'timeout'));
    await waitForCondition(() => healthy.samples.length >= ZFS_SAMPLE_TIMEOUT_MS / 1000);
    hung.controller.abort();
    healthy.controller.abort();
    await Promise.all(runs);

    expect(hung.samples).toHaveLength(0);
    expect(hung.successes).toHaveLength(0);
    expect(healthy.failures).toHaveLength(0);
    expect(healthy.samples.every((rows) => rows[0].host === 'pve2')).toBe(true);
  });

  test('writes the pools a stopped walk printed, and status-only rows for the rest', async () => {
    const transport = new FakeZfsTransport({
      status: OK(statusOf('backup', 'tank')),
      influx: (run) => ({ code: 1, stdout: poolLine('backup', run + 1, run), stderr: '' }),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    expect(pool(h.samples[1], 'backup')?.readOpsPerSec).toBe(1);
    expect(pool(h.samples[1], 'tank')).toMatchObject({ state: 'ONLINE', capacityAllocBytes: '100', capacityFreeBytes: '900', readOpsPerSec: null });
    expect(h.failures).toHaveLength(0);
  });

  test('shows a failed read while zpool_influxdb prints no pool at all, and clears it once one arrives', async () => {
    let failing = true;
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (run) => (failing ? { code: 1, stdout: '', stderr: 'Unable to open /dev/zfs' } : poolLine('tank', run + 1, run)),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.failures.length >= 1);
    expect(h.failures).toEqual([['error', null]]);
    expect(h.successes).toHaveLength(0);
    expect(pool(h.samples[0])).toMatchObject({ state: 'ONLINE', readOpsPerSec: null });

    failing = false;
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    expect(h.failures).toEqual([['error', null]]);
    h.controller.abort();
    await run;
  });

  test('shows a failed read when zpool_influxdb ends without an exit status, and logs it once', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (run) => ({ code: null, stdout: poolLine('tank', run + 1, run), stderr: '' }),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 3);
    h.controller.abort();
    await run;
    const logged = errors.mock.calls.filter(([message]) => String(message).includes('without an exit status'));
    errors.mockRestore();

    expect(h.failures).toEqual([['error', null]]);
    expect(h.successes).toHaveLength(0);
    expect(h.samples.every((rows) => pool(rows)?.readOpsPerSec === null && pool(rows)?.state === 'ONLINE')).toBe(true);
    expect(logged).toHaveLength(1);
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('logs each episode of runs without an exit status once, so a later episode reaches the worker logs too', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const crashed = (run: number) => run < 2 || run >= 4;
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (run) => (crashed(run) ? { code: null, stdout: '', stderr: '' } : poolLine('tank', run + 1, run)),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(7);
    await waitForCondition(() => h.samples.length >= 6);
    h.controller.abort();
    await run;
    const logged = errors.mock.calls.filter(([message]) => String(message).includes('without an exit status'));
    errors.mockRestore();

    expect(logged).toHaveLength(2);
    expect(h.failures).toEqual([['error', null], ['error', null]]);
  });

  test('shows a failed read when zpool_influxdb prints nothing and fails before zpool status has answered', async () => {
    const transport = new FakeZfsTransport({ status: 'hang', influx: () => ({ code: 1, stdout: '', stderr: 'Unable to open /dev/zfs' }) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.failures.length >= 1);
    h.controller.abort();
    await run;

    expect(h.failures).toEqual([['error', null]]);
    expect(h.successes).toHaveLength(0);
    expect(h.samples).toHaveLength(0);
  });

  test('ends the session as a failed read when zpool status ends without an exit status', async () => {
    const transport = new FakeZfsTransport({ status: { code: null, stdout: '', stderr: '' }, influx: (run) => poolLine('tank', run + 1, run) });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => h.failures.length === 1);
    h.controller.abort();
    await run;

    expect(h.failures).toEqual([['error', null]]);
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('logs a zpool_influxdb hang once while the node keeps stopping it at its time limit or it fails, and once when it reads again', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const infos = spyOn(console, 'info').mockImplementation(() => undefined);
    let blocked = true;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (run) => (blocked ? null : poolLine('tank', run + 1, run)) });
    const h = harness(transport);
    const run = h.collector.run();
    const hangLines = () => errors.mock.calls.filter(([message]) => String(message).includes('zpool_influxdb gave no answer'));
    const answerLines = () => infos.mock.calls.filter(([message]) => String(message).includes('zpool_influxdb answers again'));
    try {
      await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
      await waitForCondition(() => hangLines().length === 1);
      const session = transport.sessions[0];
      for (let hang = 0; hang < 3; hang++) {
        const checks = session.livenessChecks;
        session.releaseInflux({ code: DISPATCH_EXIT_TIMEOUT, stdout: '', stderr: '' });
        await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
        await waitForCondition(() => session.livenessChecks > checks && session.influxOutstanding === 1);
      }
      expect(session.influxRuns).toBe(4);
      expect(hangLines()).toHaveLength(1);
      expect(answerLines()).toHaveLength(0);

      const checks = session.livenessChecks;
      session.releaseInflux({ code: 1, stdout: '', stderr: 'Unable to open /dev/zfs' });
      await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
      await waitForCondition(() => session.livenessChecks > checks && session.influxOutstanding === 1);
      expect(session.influxRuns).toBe(5);
      expect(answerLines()).toHaveLength(0);
      expect(hangLines()).toHaveLength(1);

      blocked = false;
      session.releaseInflux(poolLine('tank', 1, 0));
      await h.steps(3);
      await waitForCondition(() => h.successes.length >= 1);
      expect(answerLines()).toHaveLength(1);
      expect(hangLines()).toHaveLength(1);
      h.controller.abort();
      await run;
    } finally {
      errors.mockRestore();
      infos.mockRestore();
    }
  });

  test('shows a hung read, not a failed one, when the node stops a zpool_influxdb run at its time limit', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (run) => ({ code: DISPATCH_EXIT_TIMEOUT, stdout: poolLine('tank', run + 1, run), stderr: '' }),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 3);
    h.controller.abort();
    await run;
    const logged = errors.mock.calls.filter(([message]) => String(message).includes('ran past the time limit on the node'));
    errors.mockRestore();

    expect(h.failures).toEqual([['timeout', null]]);
    expect(h.samples.every((rows) => pool(rows)?.readOpsPerSec === null && pool(rows)?.state === 'ONLINE')).toBe(true);
    expect(logged).toHaveLength(1);
  });

  test('keeps the session and the last layout when the node stops a zpool status run at its time limit', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (run) => poolLine('tank', run + 1, run) });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions[0]?.statusCalls === 1);
    transport.behaviour.status = { code: DISPATCH_EXIT_TIMEOUT, stdout: '', stderr: '' };
    await h.steps(7);
    await waitForCondition(() => h.samples.length >= 6 && transport.sessions[0].statusCalls === 2);
    h.controller.abort();
    await run;

    expect(h.failures).toHaveLength(0);
    expect(transport.sessions).toHaveLength(1);
    expect(pool(h.samples.at(-1)!)).toMatchObject({ readOpsPerSec: 1, state: 'ONLINE' });
  });

  test('tells a node on OpenZFS 2.2 or older that it needs 2.3, and retries it slowly', async () => {
    const transport = new FakeZfsTransport({ status: { code: 2, stdout: '', stderr: "invalid option 'j'\nusage:\n" }, influx: () => poolLine('tank', 1, 1) });
    const h = harness(transport);
    const failed = h.nextFailure();
    const timer = await captureBackoff(() => void h.collector.run());
    await failed;
    expect(h.failures[0]).toEqual(['openzfs_too_old', null]);
    expect(timer.delayMs).toBe(ZFS_SLOW_RETRY_MS);
    h.controller.abort();
  });

  test('ends a session whose zpool_influxdb prints past the output cap', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => 'x'.repeat(MAX_EXEC_OUTPUT_BYTES + 1) });
    timers = mockSetTimeout({ leaveRealMs: QUERY_TIME_LIMIT_MS });
    const h = harness(transport);
    const failed = h.nextFailure();
    const run = h.collector.run();
    await failed;
    h.controller.abort();
    await run;
    expect(h.failures[0]).toEqual(['error', null]);
    expect(h.samples).toHaveLength(0);
  });

  test('marks a node missing zpool_influxdb', async () => {
    const transport = new FakeZfsTransport({ influxExit: 127 });
    timers = mockSetTimeout({ leaveRealMs: QUERY_TIME_LIMIT_MS });
    const h = harness(transport);
    const failed = h.nextFailure();
    const run = h.collector.run();
    await failed;
    h.controller.abort();
    await run;
    expect(h.failures[0]).toEqual(['influxdb_missing', null]);
  });

  test('marks a refused key, tries again by itself after 5 minutes and collects once the key is accepted', async () => {
    const transport = new FakeZfsTransport({
      connectError: new ZfsSshError('key_refused', 'All configured authentication methods failed'),
      status: OK(TANK_STATUS),
      influx: (request) => poolLine('tank', request + 1, request),
    });
    const h = harness(transport);
    const failed = h.nextFailure();
    const timer = await captureBackoff(() => void h.collector.run());
    await failed;
    expect(h.failures[0]).toEqual(['key_refused', null]);
    expect(timer.delayMs).toBe(5 * 60 * 1000);
    expect(transport.sessions).toHaveLength(0);

    transport.behaviour.connectError = null;
    void timer.fn();
    await h.steps(2);
    await waitForCondition(() => h.samples.length >= 1);
    h.controller.abort();
  });

  test('keeps a wake that arrives during an attempt, so the next backoff returns at once', async () => {
    const transport = new FakeZfsTransport({ connectError: new ZfsSshError('key_refused', 'refused') });
    const h = harness(transport);
    let wokeDuringAttempt = false;
    const original = transport.connect.bind(transport);
    transport.connect = (target, options) => {
      if (!wokeDuringAttempt) {
        wokeDuringAttempt = true;
        h.collector.wake();
      }
      return original(target, options);
    };
    const run = h.collector.run();
    await waitForCondition(() => transport.attempts.length >= 2);
    h.controller.abort();
    await run;
  });

  test('drops a wake made moot by a working session, so its next failure still backs off', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(2);
    h.collector.wake();
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    const timer = await captureBackoff(() => transport.sessions[0].close());
    expect(timer.delayMs).toBe(1000);
    h.controller.abort();
    await run;
  });

  test('skips a line it does not know, logs it once without its control characters, and still writes the sample', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const transport = new FakeZfsTransport({
        status: OK(TANK_STATUS),
        influx: (request) => `zpool_stats,name=tank \u001b[31mgarbage\r\n${poolLine('tank', request + 1, request)}`,
      });
      const h = harness(transport);
      const run = h.collector.run();
      await h.steps(3);
      await waitForCondition(() => h.samples.length >= 2);
      h.controller.abort();
      await run;
      const logged = errors.mock.calls.filter(([message]) => String(message).includes('cannot read'));

      expect(pool(h.samples[1])?.entity).toBe('tank');
      expect(logged).toHaveLength(1);
      expect(String(logged[0][0])).not.toContain('\u001b');
      expect(String(logged[0][0])).not.toContain('\r');
    } finally {
      errors.mockRestore();
    }
  });

  test('writes a host row each second for a node with no pools', async () => {
    const transport = new FakeZfsTransport({ status: OK(EMPTY_STATUS), influx: () => '' });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    expect(h.samples[0]).toEqual([expect.objectContaining({ host: 'pve1', entityType: 'host', pool: '' })]);
    expect(h.failures).toHaveLength(0);
    expect(h.successes.length).toBeGreaterThanOrEqual(2);
    expect(h.successes.every((at) => at === null)).toBe(true);
  });

  test('picks up a pool imported since the last sample', async () => {
    let imported = false;
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => poolLine('tank', request + 1, request) + (imported ? poolLine('backup', request + 1, request) : ''),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(2);
    imported = true;
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 3);
    h.controller.abort();
    await run;

    expect(pool(h.samples[0], 'backup')).toBeUndefined();
    expect(pool(h.samples.at(-1)!, 'backup')).toMatchObject({ entity: 'backup', entityType: 'pool' });
  });

  test('closes the session within the same turn when it is stopped', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolLine('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(1);
    h.collector.stop();
    expect(transport.sessions[0].closed).toBe(true);
    await run;
  });
});

describe('hasRates', () => {
  const blank: NewZFSStat = {
    time: new Date(0),
    host: 'pve1',
    pool: 'tank',
    entity: 'tank',
    entityType: 'pool',
    indent: 0,
    capacityAllocBytes: null,
    capacityFreeBytes: null,
    readOpsPerSec: null,
    writeOpsPerSec: null,
    readBytesPerSec: null,
    writeBytesPerSec: null,
    state: 'ONLINE',
    readErrors: null,
    writeErrors: null,
    checksumErrors: null,
  };

  test.each(['readOpsPerSec', 'writeOpsPerSec', 'readBytesPerSec', 'writeBytesPerSec'] as const)('counts a row whose only rate is %s, so it moves the last success', (field) => {
    expect(hasRates({ ...blank, [field]: 0 })).toBe(true);
  });

  test('does not count a row without rates', () => {
    expect(hasRates({ ...blank, capacityAllocBytes: '100', capacityFreeBytes: '900', readErrors: '0' })).toBe(false);
  });
});
