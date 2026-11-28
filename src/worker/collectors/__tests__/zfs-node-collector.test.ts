import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NewZFSStat } from '@/lib/database/repositories/stats-repository';
import type { ZfsNodeFailure } from '@/lib/zfs/node-state';
import { ZfsSshError } from '@/lib/zfs/ssh-transport';
import { ZPOOL_INFLUXDB_STDIO_BLOCK_BYTES } from '@/lib/zfs/zpool-influxdb';
import { EMPTY_STATUS, FakeZfsTransport, ManualTicker } from '@/lib/test/fake-zfs-ssh';
import { mockSetTimeout, type CapturedTimer, type TimerMock } from '@/lib/test/mock-timers';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import {
  ZFS_HEALTHY_SESSION_MS,
  ZFS_MAX_SAMPLE_LINES,
  ZFS_QUICK_CHANNEL_RESTARTS,
  ZFS_SAMPLE_TIMEOUT_MS,
  ZFS_SLOW_RETRY_MS,
  ZfsNodeCollector,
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

function poolEnd(pool: string): string {
  return `zpool_vdev_stats,name=${pool},vdev=root sync_r_active_queue=0u 1\n`;
}

function poolSample(pool: string, seconds: number, readOps: number): string {
  return poolLine(pool, seconds, readOps) + poolEnd(pool);
}

/** A line the parser skips, long enough that `text` plus it is `length` bytes. */
function padTo(text: string, length: number): string {
  return `${text}pad x=${'1'.repeat(length - text.length - 'pad x=u 1\n'.length)}u 1\n`;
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

function harness(transport: FakeZfsTransport, node = NODE) {
  const ticker = new ManualTicker();
  const samples: NewZFSStat[][] = [];
  const failures: [ZfsNodeFailure, string | null | undefined][] = [];
  const successes: Date[] = [];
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
      },
      insertRows: async (rows) => {
        samples.push(rows);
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
  return { ticker, samples, failures, successes, controller, collector, step, steps, nextFailure };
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
  const mock: TimerMock = mockSetTimeout({ onSchedule: (timer) => resolveTimer(timer) });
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

  test('asks zpool_influxdb once a second and writes rates, leaving the first sample blank', async () => {
    let ops = 0;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, (ops += 10)) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    expect(pool(h.samples[0])?.readOpsPerSec).toBeNull();
    expect(pool(h.samples[1])).toMatchObject({ host: 'pve1', entity: 'tank', readOpsPerSec: 10, readBytesPerSec: 40960 });
    expect(transport.sessions).toHaveLength(1);
    expect(h.successes.length).toBeGreaterThanOrEqual(1);
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('leaves a sample blank, never negative, when counters go backwards after an export and import', async () => {
    const counters = [100, 200, 5, 15];
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => (request < counters.length ? poolSample('tank', request + 1, counters[request]) : null),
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
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, 1000 + request) });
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

  test('reconnects with a growing backoff while the node is unreachable', async () => {
    const transport = new FakeZfsTransport({ connectError: new ZfsSshError('unreachable', 'connect ECONNREFUSED') });
    const scheduled: number[] = [];
    let onBackoff: (() => void) | null = null;
    timers = mockSetTimeout({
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
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request) });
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
    const transport = new FakeZfsTransport({ fingerprint: 'SHA256:other-machine', status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request) });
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
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request * 10) });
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
    const transport = new FakeZfsTransport({ status: 'hang', influx: (request) => poolSample('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 2);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));
    const session = transport.sessions[0];
    const successesWhileHung = h.successes.length;
    const samplesWhileHung = h.samples.length;
    await h.steps(3);

    expect(session.statusCalls).toBe(1);
    expect(session.closed).toBe(false);
    expect(h.samples.length).toBeGreaterThan(samplesWhileHung);
    expect(h.successes.length).toBe(successesWhileHung);
    expect(h.failures.map(([state]) => state)).toEqual(['timeout']);

    session.releaseStatus(OK(TANK_STATUS));
    await h.steps(2);
    await waitForCondition(() => h.successes.length > successesWhileHung);
    h.controller.abort();
    await run;
  });

  test('starts a new channel when zpool_influxdb answers nothing while zpool status answers', async () => {
    const transport: FakeZfsTransport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => (transport.sessions.length > 1 ? poolSample('tank', request + 1, request) : ''),
    });
    const connect = transport.connect.bind(transport);
    let reconnect: (() => void) | null = null;
    transport.connect = (target, options) => {
      if (transport.attempts.length === 0) return connect(target, options);
      return new Promise((resolve) => {
        reconnect = () => resolve(connect(target, options));
      });
    };
    const h = harness(transport);
    const run = h.collector.run();
    h.collector.wake();
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000);
    await waitForCondition(() => reconnect !== null);
    const first = transport.sessions[0];
    expect(first.closed).toBe(true);

    expect(first.livenessChecks).toBe(1);
    expect(first.streams[0].requests).toBe(1);
    expect(h.samples).toHaveLength(0);
    expect(h.failures.every(([state]) => state === 'timeout')).toBe(true);

    reconnect!();
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    expect(transport.sessions).toHaveLength(2);
    h.controller.abort();
    await run;
  });

  test('waits on a blocked pool with one request outstanding, writes nothing meanwhile, and reads the late answer as one sample', async () => {
    const disks = Math.ceil(ZFS_MAX_SAMPLE_LINES / 2);
    const answer = (request: number) => {
      let text = poolLine('tank', request + 1, request);
      for (let disk = 1; disk < disks; disk++) {
        text += poolLine('tank', request + 1, request).replace('vdev=root ', `vdev=root/disk-${disk} `);
      }
      return text + poolEnd('tank');
    };
    let blocked = true;
    const transport = new FakeZfsTransport({ status: 'hang', influx: (request) => (blocked ? null : answer(request)) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3 * (ZFS_SAMPLE_TIMEOUT_MS / 1000) + 2);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));
    const session = transport.sessions[0];
    const stream = session.streams[0];

    expect(stream.requests).toBe(1);
    expect(session.livenessChecks).toBe(3);
    expect(session.closed).toBe(false);
    expect(h.samples).toHaveLength(0);

    blocked = false;
    stream.pump();
    session.releaseStatus(OK(TANK_STATUS));
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    expect(session.closed).toBe(false);
    expect(h.failures.map(([state]) => state)).toEqual(['timeout']);
    expect(stream.requests).toBe(2);
    h.controller.abort();
    await run;
  });

  test('keeps an answer that arrives while the liveness check runs, instead of restarting the channel', async () => {
    let blocked = true;
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => (blocked ? null : poolSample('tank', request + 1, request)) });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions.length === 1);
    const session = transport.sessions[0];
    const probe: { answer: ((alive: boolean) => void) | null } = { answer: null };
    session.isResponsive = () => new Promise((resolve) => {
      probe.answer = resolve;
    });
    while (probe.answer === null) await h.step();

    blocked = false;
    session.streams[0].pump();
    probe.answer(true);
    await h.steps(2);
    await waitForCondition(() => h.successes.length >= 1);
    expect(session.closed).toBe(false);
    expect(transport.sessions).toHaveLength(1);
    h.controller.abort();
    await run;
  });

  test('waits for the rest of an answer that stopped part way before asking again', async () => {
    let blocked = true;
    const transport = new FakeZfsTransport({
      status: OK(statusOf('backup', 'tank')),
      influx: (request) => {
        const first = padTo(poolSample('backup', request + 1, request), ZPOOL_INFLUXDB_STDIO_BLOCK_BYTES + 500);
        return request === 0 && blocked ? { printed: first } : first + poolSample('tank', request + 1, request);
      },
    });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions[0]?.statusCalls === 1);
    transport.behaviour.status = 'hang';
    const session = transport.sessions[0];
    const stream = session.streams[0];
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000 + 3);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));

    expect(stream.requests).toBe(1);
    expect(h.samples).toHaveLength(1);
    expect(pool(h.samples[0], 'backup')?.readErrors).toBe('0');
    expect(pool(h.samples[0], 'tank')).toMatchObject({ state: 'ONLINE', readErrors: null });

    blocked = false;
    stream.pump();
    session.releaseStatus(OK(statusOf('backup', 'tank')));
    await h.steps(3);
    await waitForCondition(() => h.samples.length >= 3);
    expect(pool(h.samples[1], 'tank')?.readErrors).toBe('0');
    expect(pool(h.samples[1], 'backup')).toBeUndefined();
    expect(pool(h.samples[2], 'tank')?.readErrors).toBe('0');
    expect(pool(h.samples[2], 'backup')?.readErrors).toBe('0');
    expect(stream.queued).toBe(0);
    expect(session.closed).toBe(false);
    h.controller.abort();
    await run;
  });

  test('asks again at once when execd ends an answer before the last pool, since it flushed and is waiting', async () => {
    const transport = new FakeZfsTransport({ status: OK(statusOf('backup', 'tank')), influx: (request) => poolSample('backup', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(20);
    await waitForCondition(() => h.samples.length >= 9);
    expect(transport.sessions[0].streams[0].requests).toBeGreaterThanOrEqual(10);
    expect(h.samples.every((rows) => pool(rows, 'tank')?.readErrors === null)).toBe(true);
    expect(h.failures).toHaveLength(0);
    h.controller.abort();
    await run;
  });

  test('writes nothing for an owed pool that was exported meanwhile, not a row for a node with no pools', async () => {
    const transport = new FakeZfsTransport({
      status: OK(statusOf('backup', 'tank')),
      influx: () => ({ printed: padTo(poolSample('backup', 1, 0), ZPOOL_INFLUXDB_STDIO_BLOCK_BYTES) }),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await waitForCondition(() => transport.sessions[0]?.statusCalls === 1);
    transport.behaviour.status = OK(statusOf('backup'));
    await h.steps(8);
    await waitForCondition(() => transport.sessions[0].statusCalls >= 2);
    await h.steps(2);
    h.controller.abort();
    await run;

    expect(h.samples).toHaveLength(1);
    expect(h.samples.flat().some((row) => row.entityType === 'host')).toBe(false);
  });

  test('places the devices of a pool that lands in an owed answer it was not owed for', async () => {
    const fixtures = join(import.meta.dir, '../../../lib/zfs/__tests__/fixtures');
    const status = readFileSync(join(fixtures, 'zpool-status-2.4.4.json'), 'utf-8');
    const answer = readFileSync(join(fixtures, 'zpool-influxdb-2.4.4-sample1.txt'), 'utf-8');
    const rpool = answer.split('\n').filter((line) => line.includes('name=rpool')).map((line) => `${line}\n`).join('');
    const transport = new FakeZfsTransport({ status: OK(status), influx: () => ({ printed: padTo(rpool, ZPOOL_INFLUXDB_STDIO_BLOCK_BYTES) }) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(2);
    await waitForCondition(() => h.samples.length === 1);
    transport.sessions[0].streams[0].emit(rpool);
    await h.steps(2);
    await waitForCondition(() => h.samples.length === 2);
    h.controller.abort();
    await run;

    const rows = h.samples[1].filter((row) => row.pool === 'rpool');
    expect(rows.some((row) => row.entityType === 'disk' && row.readErrors !== null)).toBe(true);
  });

  test('restarts the channel only for a status read that started after the request, not one that only finished after it', async () => {
    const transport = new FakeZfsTransport({ status: 'hang', influx: () => null });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(3);
    const session = transport.sessions[0];
    session.releaseStatus(OK(TANK_STATUS));
    await h.steps(ZFS_SAMPLE_TIMEOUT_MS / 1000);
    await waitForCondition(() => h.failures.some(([state]) => state === 'timeout'));
    await h.step();
    expect(session.closed).toBe(false);
    expect(transport.sessions).toHaveLength(1);
    h.controller.abort();
    await run;
  });

  test('counts quick channel restarts again after a good sample', async () => {
    const transport: FakeZfsTransport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => (transport.sessions.length === ZFS_QUICK_CHANNEL_RESTARTS && request === 0 ? poolSample('tank', 1, 0) : ''),
    });
    const h = harness(transport);
    const run = h.collector.run();
    const delays: number[] = [];
    for (let restart = 0; restart < ZFS_QUICK_CHANNEL_RESTARTS; restart++) {
      await waitForCondition(() => transport.sessions.length === restart + 1);
      const answered = restart === ZFS_QUICK_CHANNEL_RESTARTS - 1;
      for (let i = 0; i < ZFS_SAMPLE_TIMEOUT_MS / 1000 - (answered ? 0 : 1); i++) await h.step();
      await waitForCondition(() => h.ticker.waiting);
      const timer = await captureBackoff(() => h.ticker.release());
      delays.push(timer.delayMs);
      void timer.fn();
    }
    h.controller.abort();
    await run;

    expect(h.samples.length).toBeGreaterThan(0);
    expect(delays.every((delay) => delay < ZFS_SLOW_RETRY_MS)).toBe(true);
  });

  test('retries a channel that keeps answering nothing slowly after a few quick restarts', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => '' });
    const h = harness(transport);
    const run = h.collector.run();
    const delays: number[] = [];
    for (let restart = 0; restart < ZFS_QUICK_CHANNEL_RESTARTS; restart++) {
      await waitForCondition(() => transport.sessions.length === restart + 1);
      for (let i = 0; i < ZFS_SAMPLE_TIMEOUT_MS / 1000 - 1; i++) await h.step();
      await waitForCondition(() => h.ticker.waiting);
      const timer = await captureBackoff(() => h.ticker.release());
      delays.push(timer.delayMs);
      void timer.fn();
    }
    h.controller.abort();
    await run;

    expect(delays.slice(0, -1).every((delay) => delay < ZFS_SLOW_RETRY_MS)).toBe(true);
    expect(delays.at(-1)).toBe(ZFS_SLOW_RETRY_MS);
    expect(h.failures.every(([state]) => state === 'timeout')).toBe(true);
  });

  test('tells a dead connection from a hung pool: no answer to the liveness check is unreachable', async () => {
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => null, responsive: false });
    timers = mockSetTimeout();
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
      new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request) }),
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

  test('waits for every pool of a sample split across a tick instead of writing it without one', async () => {
    const transport = new FakeZfsTransport({
      status: OK(statusOf('backup', 'tank')),
      influx: (request) => poolSample('backup', request + 1, request) + (request === 1 ? '' : poolSample('tank', request + 1, request)),
    });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(2);
    transport.sessions[0].streams[0].emit(poolSample('tank', 2, 1));
    await h.steps(1);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    for (const rows of h.samples.slice(0, 2)) {
      expect(pool(rows, 'tank')?.readErrors).toBe('0');
      expect(pool(rows, 'backup')?.readErrors).toBe('0');
    }
    expect(pool(h.samples[1], 'tank')?.readOpsPerSec).toBe(1);
  });

  test('writes status-only rows for a pool zpool_influxdb stopped before', async () => {
    const transport = new FakeZfsTransport({ status: OK(statusOf('backup', 'tank')), influx: (request) => poolLine('backup', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 1);
    h.controller.abort();
    await run;

    expect(pool(h.samples[0], 'tank')).toMatchObject({ state: 'ONLINE', capacityAllocBytes: '100', capacityFreeBytes: '900', readOpsPerSec: null });
  });

  test('ends a session whose zpool_influxdb prints more lines than any pool has', async () => {
    const flood = Array.from({ length: ZFS_MAX_SAMPLE_LINES + 1 }, (_, i) => poolLine('tank', 1, i)).join('');
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => flood });
    timers = mockSetTimeout();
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
    timers = mockSetTimeout();
    const h = harness(transport);
    const failed = h.nextFailure();
    const run = h.collector.run();
    await failed;
    h.controller.abort();
    await run;
    expect(h.failures[0]).toEqual(['influxdb_missing', null]);
  });

  test('marks a refused key and retries it slowly, so the node\'s auth log is not flooded', async () => {
    const transport = new FakeZfsTransport({ connectError: new ZfsSshError('key_refused', 'All configured authentication methods failed') });
    const h = harness(transport);
    const failed = h.nextFailure();
    const timer = await captureBackoff(() => void h.collector.run());
    await failed;
    expect(h.failures[0]).toEqual(['key_refused', null]);
    expect(timer.delayMs).toBe(ZFS_SLOW_RETRY_MS);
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
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request) });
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

  test('ends a session whose zpool_influxdb prints more bytes or pools than any sample has', async () => {
    for (const flood of [
      `zpool_stats,name=${'p'.repeat(1024 * 1024 - 64)} x=1u 1\n`.repeat(17),
      Array.from({ length: 1001 }, (_, i) => poolEnd(`pool${i}`)).join(''),
    ]) {
      const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: () => flood });
      timers = mockSetTimeout();
      const h = harness(transport);
      const failed = h.nextFailure();
      const run = h.collector.run();
      await failed;
      h.controller.abort();
      await run;
      timers.restore();
      timers = null;
      expect(h.failures[0]).toEqual(['error', null]);
    }
  });

  test('skips a line it does not know, logs it once without its control characters, and still writes the sample', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const transport = new FakeZfsTransport({
        status: OK(TANK_STATUS),
        influx: (request) => `zpool_stats,name=tank \u001b[31mgarbage\r\n${poolSample('tank', request + 1, request)}`,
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
    const transport = new FakeZfsTransport({ status: OK(EMPTY_STATUS), influx: () => null });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(4);
    await waitForCondition(() => h.samples.length >= 2);
    h.controller.abort();
    await run;

    expect(h.samples[0]).toEqual([expect.objectContaining({ host: 'pve1', entityType: 'host', pool: '' })]);
    expect(h.failures).toHaveLength(0);
  });

  test('picks up a pool imported while the channel runs on the next sample', async () => {
    let imported = false;
    const transport = new FakeZfsTransport({
      status: OK(TANK_STATUS),
      influx: (request) => poolSample('tank', request + 1, request) + (imported ? poolSample('backup', request + 1, request) : ''),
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
    const transport = new FakeZfsTransport({ status: OK(TANK_STATUS), influx: (request) => poolSample('tank', request + 1, request) });
    const h = harness(transport);
    const run = h.collector.run();
    await h.steps(1);
    h.collector.stop();
    expect(transport.sessions[0].closed).toBe(true);
    await run;
  });
});
