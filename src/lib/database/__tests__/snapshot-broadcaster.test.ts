import { describe, it, expect, beforeEach, afterEach, jest, mock, spyOn } from 'bun:test';
import { SnapshotBroadcaster } from '@/lib/database/snapshot-broadcaster';
import type { ConnectListener } from '@/lib/database/pg-listener';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

beforeEach(() => {
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
});

function broadcaster(connect: ConnectListener, loadSnapshot: () => Promise<string>) {
  return new SnapshotBroadcaster<string>({ name: 'TestBroadcaster', channels: ['alpha_change'], connect, loadSnapshot });
}

describe('SnapshotBroadcaster', () => {
  it('gives a subscriber that arrived while the database was down a snapshot once it listens', async () => {
    const fake = fakeListenerConnection();
    let databaseUp = false;
    let attempts = 0;
    const service = broadcaster(
      (handlers) => {
        attempts++;
        if (attempts === 2) databaseUp = true;
        return databaseUp ? fake.connect(handlers) : Promise.reject(new Error('db down'));
      },
      () => (databaseUp ? Promise.resolve('up') : Promise.reject(new Error('db down'))),
    );

    const a: string[] = [];
    const b: string[] = [];
    service.subscribe((s) => a.push(s));
    service.subscribe((s) => b.push(s));
    await waitForCondition(() => a.length >= 1 && b.length >= 1);

    expect(b.at(-1)).toBe('up');
    expect(attempts).toBe(2);
    await service.stop();
  });

  it('drops an older snapshot that settles after a newer one was delivered', async () => {
    const fake = fakeListenerConnection();
    const pending: ((s: string) => void)[] = [];
    const service = broadcaster(fake.connect, () => new Promise((resolve) => pending.push(resolve)));

    const received: string[] = [];
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => pending.length === 1);
    fake.notify('alpha_change');
    await waitForCondition(() => pending.length === 2);

    pending[1]('second');
    await waitForCondition(() => received.length === 1);
    pending[0]('first');
    fake.notify('alpha_change');
    await waitForCondition(() => pending.length === 3);
    pending[2]('third');
    await waitForCondition(() => received.length === 2);

    expect(received).toEqual(['second', 'third']);
    await service.stop();
  });

  it('still sends a NOTIFY reload to an earlier subscriber when a later subscriber load settles first', async () => {
    const fake = fakeListenerConnection();
    const pending: ((s: string) => void)[] = [];
    const service = broadcaster(fake.connect, () => new Promise((resolve) => pending.push(resolve)));
    const a: string[] = [];
    service.subscribe((s) => a.push(s));
    await waitForCondition(() => pending.length === 1);
    pending[0]('v1');
    await waitForCondition(() => a.length === 1);

    fake.notify('alpha_change');
    await waitForCondition(() => pending.length === 2);
    const b: string[] = [];
    service.subscribe((s) => b.push(s));
    await waitForCondition(() => pending.length === 3);
    pending[2]('v2');
    await waitForCondition(() => b.length === 1);
    pending[1]('v2');
    await waitForCondition(() => a.length === 2);

    expect(a).toEqual(['v1', 'v2']);
    expect(b).toEqual(['v2']);
    await service.stop();
  });

  it('still sends the first subscriber its first snapshot when a second subscriber load settles first', async () => {
    const fake = fakeListenerConnection();
    const pending: ((s: string) => void)[] = [];
    const service = broadcaster(fake.connect, () => new Promise((resolve) => pending.push(resolve)));
    const a: string[] = [];
    service.subscribe((s) => a.push(s));
    await waitForCondition(() => pending.length === 1);
    const b: string[] = [];
    service.subscribe((s) => b.push(s));
    await waitForCondition(() => pending.length === 2);
    pending[1]('state');
    await waitForCondition(() => b.length === 1);
    pending[0]('state');
    await waitForCondition(() => a.length === 1);

    expect(a).toEqual(['state']);
    expect(b).toEqual(['state']);
    await service.stop();
  });

  it('sends nothing to a subscriber that left while its load was in flight', async () => {
    const fake = fakeListenerConnection();
    const pending: ((s: string) => void)[] = [];
    const service = broadcaster(fake.connect, () => new Promise((resolve) => pending.push(resolve)));
    const stays: string[] = [];
    const leaves: string[] = [];
    service.subscribe((s) => stays.push(s));
    await waitForCondition(() => pending.length === 1);
    const unsubscribe = service.subscribe((s) => leaves.push(s));
    await waitForCondition(() => pending.length === 2);
    unsubscribe();
    pending[1]('late');
    pending[0]('first');
    await waitForCondition(() => stays.length === 1);

    expect(leaves).toEqual([]);
    await service.stop();
  });

  it('sends a resubscribed callback no load started before it subscribed again', async () => {
    const fake = fakeListenerConnection();
    const pending: ((s: string) => void)[] = [];
    const service = broadcaster(fake.connect, () => new Promise((resolve) => pending.push(resolve)));
    const stays: string[] = [];
    service.subscribe((s) => stays.push(s));
    await waitForCondition(() => pending.length === 1);
    pending[0]('first');
    await waitForCondition(() => stays.length === 1);

    const received: string[] = [];
    const callback = (s: string) => received.push(s);
    service.subscribe(callback)();
    await waitForCondition(() => pending.length === 2);
    service.subscribe(callback);
    await waitForCondition(() => pending.length === 3);
    pending[1]('old-sub-load');
    pending[2]('new-sub-load');
    await waitForCondition(() => received.length === 1);

    expect(received).toEqual(['new-sub-load']);
    await service.stop();
  });

  it('sends a subscriber whose own first load failed the NOTIFY load that settles after it', async () => {
    const fake = fakeListenerConnection();
    const pending: { resolve: (s: string) => void; reject: (err: Error) => void }[] = [];
    const service = broadcaster(
      fake.connect,
      () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    );
    const a: string[] = [];
    service.subscribe((s) => a.push(s));
    await waitForCondition(() => pending.length === 1);
    pending[0].resolve('v1');
    await waitForCondition(() => a.length === 1);

    fake.notify('alpha_change');
    await waitForCondition(() => pending.length === 2);
    const b: string[] = [];
    service.subscribe((s) => b.push(s));
    await waitForCondition(() => pending.length === 3);
    pending[2].reject(new Error('db down'));
    await waitForCondition(() => errorSpy.mock.calls.length === 1);
    pending[1].resolve('v2');
    await waitForCondition(() => a.length === 2);

    expect(b).toEqual(['v2']);
    await service.stop();
  });

  it('listens again when a subscriber arrives after stop', async () => {
    const fake = fakeListenerConnection();
    let connects = 0;
    const service = broadcaster(
      (handlers) => {
        connects++;
        return fake.connect(handlers);
      },
      () => Promise.resolve('x'),
    );
    service.subscribe(() => undefined);
    await waitForCondition(() => fake.listened().length === 1);
    await service.stop();
    service.subscribe(() => undefined);
    await waitForCondition(() => connects === 2);

    expect(fake.close).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('keeps delivering to new subscribers and on NOTIFY when one load never settles', async () => {
    const fake = fakeListenerConnection();
    let calls = 0;
    const service = broadcaster(
      fake.connect,
      () => (++calls === 1 ? new Promise<string>(() => undefined) : Promise.resolve('loaded')),
    );

    const first: string[] = [];
    const second: string[] = [];
    service.subscribe((s) => first.push(s));
    await waitForCondition(() => calls === 1);
    service.subscribe((s) => second.push(s));
    await waitForCondition(() => second.length === 1);
    fake.notify('alpha_change');
    await waitForCondition(() => first.length === 1 && second.length === 2);

    expect(first).toEqual(['loaded']);
    await service.stop();
  });

  it('keeps listening until the last subscriber leaves', async () => {
    const fake = fakeListenerConnection();
    const service = broadcaster(fake.connect, () => Promise.resolve('loaded'));
    const first: string[] = [];
    const second: string[] = [];
    const unsubFirst = service.subscribe((s) => first.push(s));
    await waitForCondition(() => first.length === 1);
    const unsubSecond = service.subscribe((s) => second.push(s));
    await waitForCondition(() => second.length === 1);

    unsubFirst();
    expect(fake.close).not.toHaveBeenCalled();
    unsubSecond();
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('ends with one live connection when a re-subscribe lands while the first is still being acquired', async () => {
    const fakes = [fakeListenerConnection(), fakeListenerConnection()];
    const acquisitions: (() => void)[] = [];
    const service = broadcaster(
      (handlers) => new Promise((resolve) => {
        const fake = fakes[acquisitions.length];
        acquisitions.push(() => resolve(fake.connect(handlers)));
      }),
      () => Promise.resolve('loaded'),
    );

    service.subscribe(() => undefined)();
    const received: string[] = [];
    service.subscribe((s) => received.push(s));
    acquisitions[0]();
    acquisitions[1]();
    await waitForCondition(() => received.length === 1);

    expect(fakes[0].close).toHaveBeenCalledTimes(1);
    expect(fakes[0].listened()).toEqual([]);
    expect(fakes[1].close).not.toHaveBeenCalled();
    await service.stop();
    expect(fakes[1].close).toHaveBeenCalledTimes(1);
  });

  it('logs a failed load and a subscriber that throws, and still reaches the others', async () => {
    const fake = fakeListenerConnection();
    let fail = true;
    const service = broadcaster(
      fake.connect,
      () => (fail ? Promise.reject(new Error('db down')) : Promise.resolve('loaded')),
    );
    const received: string[] = [];
    service.subscribe(() => {
      throw new Error('boom');
    });
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => errorSpy.mock.calls.length > 0);
    fail = false;
    fake.notify('alpha_change');
    await waitForCondition(() => received.length >= 1);

    const logged = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(logged.some((line) => line.includes('[TestBroadcaster] Failed to load snapshot'))).toBe(true);
    expect(logged.some((line) => line.includes('[TestBroadcaster] Subscriber callback failed'))).toBe(true);
    await service.stop();
  });

  it('does not try a failed load again after the last subscriber left', async () => {
    timeoutSpy.mockRestore();
    jest.useFakeTimers();
    try {
      const fake = fakeListenerConnection();
      const load = mock(() => Promise.reject<string>(new Error('db down')));
      const service = broadcaster(fake.connect, load);
      const leave = service.subscribe(() => undefined);
      while (errorSpy.mock.calls.length === 0) await Promise.resolve();
      leave();
      jest.advanceTimersByTime(1_000);
      service.subscribe(() => undefined);
      while (load.mock.calls.length < 2) await Promise.resolve();
      jest.advanceTimersByTime(1_500);
      expect(load).toHaveBeenCalledTimes(2);
      await service.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  it('tries a failed load again by itself until it works, logging the failure once', async () => {
    const fake = fakeListenerConnection();
    let loads = 0;
    const service = broadcaster(
      fake.connect,
      () => (++loads < 4 ? Promise.reject(new Error('db down')) : Promise.resolve('loaded')),
    );
    const received: string[] = [];
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => received.length === 1);

    expect(received).toEqual(['loaded']);
    expect(loads).toBe(4);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    await service.stop();
  });
});
