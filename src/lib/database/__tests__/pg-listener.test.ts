import { describe, it, expect, mock, beforeEach, afterEach, spyOn, jest } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Pool, PoolClient } from 'pg';
import {
  SharedListener,
  connectPooledListener,
  listenWithReconnect,
  type PgListenerOptions,
} from '@/lib/database/pg-listener';
import { QUERY_TIME_LIMIT_MS } from '@/lib/database/query-time-limit';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

let delays: number[];
let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;
let debugSpy: ReturnType<typeof spyOn<Console, 'debug'>>;

beforeEach(() => {
  delays = [];
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms >= 500) delays.push(ms);
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
  debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
  infoSpy.mockRestore();
  debugSpy.mockRestore();
});

function holdBackoffTimers(): { ms: number; fire: () => void }[] {
  timeoutSpy.mockRestore();
  const held: { ms: number; fire: () => void }[] = [];
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms >= 500) held.push({ ms, fire: fn });
    else queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  return held;
}

function heldResyncs() {
  const releases: (() => void)[] = [];
  const state = {
    started: 0,
    running: 0,
    maxRunning: 0,
    onListening: () => {
      state.started++;
      state.running++;
      state.maxRunning = Math.max(state.maxRunning, state.running);
      return new Promise<void>((resolve) => {
        releases.push(() => {
          state.running--;
          resolve();
        });
      });
    },
    releaseAll: () => {
      for (const release of releases.splice(0)) release();
    },
  };
  return state;
}

function start(connect: PgListenerOptions['connect'], overrides: Partial<PgListenerOptions> = {}) {
  const controller = new AbortController();
  const notifications: [string, string | undefined][] = [];
  let resyncs = 0;
  const listener = listenWithReconnect({
    name: 'TestListener',
    channels: ['alpha_change', 'beta_change'],
    connect,
    onNotification: (channel, payload) => notifications.push([channel, payload]),
    onListening: () => {
      resyncs++;
    },
    signal: controller.signal,
    ...overrides,
  });
  return {
    controller,
    notifications,
    resyncs: () => resyncs,
    done: listener.done,
    firstListen: listener.firstListen,
    requestResync: listener.requestResync,
  };
}

describe('listenWithReconnect', () => {
  it('listens on every channel, resyncs once listening, and forwards only its own channels', async () => {
    const fake = fakeListenerConnection();
    const { controller, notifications, resyncs, done } = start(fake.connect);
    await waitForCondition(() => resyncs() === 1);

    fake.notify('alpha_change', 'a');
    fake.notify('settings_change', 'x');
    fake.notify('beta_change');

    expect(fake.listened()).toEqual(['LISTEN alpha_change', 'LISTEN beta_change']);
    expect(notifications).toEqual([['alpha_change', 'a'], ['beta_change', undefined]]);
    controller.abort();
    await done;
  });

  it('resyncs only once every LISTEN is in place, on the first connection and after a reconnect', async () => {
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const listenedAtResync: string[][] = [];
    let current: FakeListenerConnection | undefined;
    const { controller, done } = start(
      (handlers) => {
        current = queue.shift()!;
        return current.connect(handlers);
      },
      { onListening: () => { listenedAtResync.push(current!.listened()); } },
    );
    await waitForCondition(() => listenedAtResync.length === 1);
    connections[0].fail();
    await waitForCondition(() => listenedAtResync.length === 2);

    expect(listenedAtResync).toEqual([
      ['LISTEN alpha_change', 'LISTEN beta_change'],
      ['LISTEN alpha_change', 'LISTEN beta_change'],
    ]);
    controller.abort();
    await done;
  });

  it('closes a lost connection, listens again on a new one and resyncs again', async () => {
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const { controller, notifications, resyncs, done } = start((handlers) => queue.shift()!.connect(handlers));
    await waitForCondition(() => resyncs() === 1);

    connections[0].fail(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
    await waitForCondition(() => resyncs() === 2);
    connections[0].notify('alpha_change');
    connections[1].notify('beta_change');

    expect(connections[0].close).toHaveBeenCalledTimes(1);
    expect(connections[1].listened()).toEqual(['LISTEN alpha_change', 'LISTEN beta_change']);
    expect(notifications).toEqual([['beta_change', undefined]]);
    expect(delays).toEqual([500]);
    controller.abort();
    await done;
  });

  it('backs off on each failed attempt and starts over once it listens', async () => {
    let attempts = 0;
    const connections: FakeListenerConnection[] = [];
    const { controller, resyncs, done } = start((handlers) => {
      attempts++;
      if (attempts <= 3 || attempts === 5) return Promise.reject(new Error('ECONNREFUSED'));
      const fake = fakeListenerConnection();
      connections.push(fake);
      return fake.connect(handlers);
    });
    await waitForCondition(() => resyncs() === 1);
    connections[0].fail();
    await waitForCondition(() => resyncs() === 2);

    expect(delays).toEqual([500, 1000, 2000, 500, 1000]);
    controller.abort();
    await done;
  });

  it('logs one error for an outage, backs off to at most 5 s, and one line once it listens again', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => undefined);
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    let attempts = 0;
    const { controller, resyncs, done } = start((handlers) => {
      attempts++;
      if (attempts === 1) return connections[0].connect(handlers);
      if (attempts <= 20) return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
      return connections[1].connect(handlers);
    });
    try {
      await waitForCondition(() => resyncs() === 1);
      connections[0].fail(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
      await waitForCondition(() => resyncs() === 2);

      expect(errorSpy.mock.calls).toEqual([
        ['[TestListener] Listener connection lost, reconnecting: terminating connection due to administrator command'],
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(infoSpy.mock.calls).toEqual([['[TestListener] Listening again after the database came back']]);
      expect(Math.max(...delays)).toBe(5_000);
      expect(delays.slice(0, 7)).toEqual([500, 1000, 2000, 4000, 5000, 5000, 5000]);
      expect(delays).toHaveLength(20);
    } finally {
      warnSpy.mockRestore();
      controller.abort();
      await done;
    }
  });

  it('logs one error, without a stack, when the database is down from the start', async () => {
    let attempts = 0;
    const healthy = fakeListenerConnection();
    const { controller, resyncs, done } = start((handlers) => {
      attempts++;
      return attempts <= 5 ? Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')) : healthy.connect(handlers);
    });
    await waitForCondition(() => resyncs() === 1);

    expect(errorSpy.mock.calls).toEqual([['[TestListener] Failed to listen, retrying: connect ECONNREFUSED 127.0.0.1:5432']]);
    controller.abort();
    await done;
  });

  it('closes a connection whose LISTEN fails and retries', async () => {
    const broken = fakeListenerConnection();
    broken.query.mockImplementation(() => Promise.reject(new Error('Connection terminated unexpectedly')));
    const healthy = fakeListenerConnection();
    const queue = [broken, healthy];
    const { controller, resyncs, done } = start((handlers) => queue.shift()!.connect(handlers));
    await waitForCondition(() => resyncs() === 1);

    expect(broken.close).toHaveBeenCalledTimes(1);
    expect(healthy.listened()).toHaveLength(2);
    controller.abort();
    await done;
  });

  it('keeps listening when the resync throws', async () => {
    const fake = fakeListenerConnection();
    let runs = 0;
    const { controller, notifications, done } = start(fake.connect, {
      onListening: () => {
        runs++;
        if (runs === 1) throw new Error('load failed');
      },
    });
    await waitForCondition(() => runs === 2);
    fake.notify('alpha_change');

    expect(notifications).toHaveLength(1);
    controller.abort();
    await done;
  });

  it('retries a failed resync with backoff while LISTEN stays in place, logging one error for the streak', async () => {
    const fake = fakeListenerConnection();
    let runs = 0;
    const { controller, done } = start(fake.connect, {
      onListening: () => {
        runs++;
        if (runs <= 3) throw new Error('timeout exceeded when trying to connect');
      },
    });
    await waitForCondition(() => runs === 4);

    expect(delays).toEqual([500, 1000, 2000]);
    expect(errorSpy.mock.calls).toEqual([
      ['[TestListener] Resync after LISTEN failed, retrying: timeout exceeded when trying to connect'],
    ]);
    expect(debugSpy).toHaveBeenCalledTimes(3);
    expect(fake.listened()).toHaveLength(2);
    controller.abort();
    await done;
  });

  it('stops retrying a failed resync once the connection is lost, and resyncs on the next LISTEN', async () => {
    const held = holdBackoffTimers();
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const listeningAtRun: boolean[] = [];
    const { controller, done } = start((handlers) => queue.shift()!.connect(handlers), {
      onListening: () => {
        listeningAtRun.push(connections[0].close.mock.calls.length === 0 || connections[1].listened().length === 2);
        if (listeningAtRun.length === 1) throw new Error('load failed');
      },
    });
    await waitForCondition(() => held.length === 1);
    connections[0].fail();
    await waitForCondition(() => held.length === 2);
    held[1].fire();
    await waitForCondition(() => listeningAtRun.length === 2);
    controller.abort();
    await done;

    expect(listeningAtRun).toEqual([true, true]);
    expect(connections[1].listened()).toHaveLength(2);
  });

  it('requestResync runs the resync again while listening, and does nothing while disconnected', async () => {
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    let attempts = 0;
    let reconnect!: () => void;
    const reconnected = new Promise<void>((resolve) => {
      reconnect = resolve;
    });
    const { controller, resyncs, requestResync, done } = start(async (handlers) => {
      attempts++;
      if (attempts === 1) return await connections[0].connect(handlers);
      await reconnected;
      return await connections[1].connect(handlers);
    });
    await waitForCondition(() => resyncs() === 1);
    requestResync();
    await waitForCondition(() => resyncs() === 2);

    connections[0].fail();
    await waitForCondition(() => attempts === 2);
    requestResync();
    expect(resyncs()).toBe(2);
    reconnect();
    await waitForCondition(() => resyncs() === 3);
    controller.abort();
    await done;
    expect(resyncs()).toBe(3);
  });

  it('requestResync retries a failed resync at once instead of waiting out the backoff', async () => {
    const held = holdBackoffTimers();
    const fake = fakeListenerConnection();
    let runs = 0;
    const { controller, requestResync, done } = start(fake.connect, {
      onListening: () => {
        runs++;
        if (runs === 1) throw new Error('load failed');
      },
    });
    await waitForCondition(() => held.length === 1);
    expect(runs).toBe(1);

    requestResync();
    await waitForCondition(() => runs === 2);
    controller.abort();
    await done;
  });

  it('closes the connection on abort and stops reconnecting', async () => {
    const fake = fakeListenerConnection();
    let attempts = 0;
    const { controller, resyncs, done } = start((handlers) => {
      attempts++;
      return fake.connect(handlers);
    });
    await waitForCondition(() => resyncs() === 1);

    controller.abort();
    expect(fake.close).toHaveBeenCalledTimes(1);
    await done;
    fake.fail();
    expect(attempts).toBe(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('stops when aborted while waiting to retry', async () => {
    timeoutSpy.mockRestore();
    let attempts = 0;
    const { controller, done } = start(() => {
      attempts++;
      return Promise.reject(new Error('ECONNREFUSED'));
    });
    await waitForCondition(() => errorSpy.mock.calls.length === 1);
    controller.abort();
    await done;

    expect(attempts).toBe(1);
  });

  it('reconnects when the connection is lost while a slow resync is still running', async () => {
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const held = heldResyncs();
    const { controller, done } = start((handlers) => queue.shift()!.connect(handlers), { onListening: held.onListening });
    await waitForCondition(() => held.started === 1);

    connections[0].fail();
    await waitForCondition(() => connections[1].listened().length === 2);
    held.releaseAll();
    await waitForCondition(() => held.started === 2);

    expect(connections[1].listened()).toEqual(['LISTEN alpha_change', 'LISTEN beta_change']);
    held.releaseAll();
    controller.abort();
    await done;
  });

  it('never runs two resyncs at once, and runs one more after a run that LISTENs interrupted', async () => {
    const connections = [fakeListenerConnection(), fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const held = heldResyncs();
    const { controller, done } = start((handlers) => queue.shift()!.connect(handlers), { onListening: held.onListening });
    await waitForCondition(() => held.started === 1);

    connections[0].fail();
    await waitForCondition(() => connections[1].listened().length === 2);
    connections[1].fail();
    await waitForCondition(() => connections[2].listened().length === 2);
    expect(held.started).toBe(1);

    held.releaseAll();
    await waitForCondition(() => held.started === 2);
    held.releaseAll();
    await waitForCondition(() => held.running === 0);

    expect(held.started).toBe(2);
    expect(held.maxRunning).toBe(1);
    controller.abort();
    await done;
  });

  it('resolves done only after a running resync settles', async () => {
    const fake = fakeListenerConnection();
    const held = heldResyncs();
    const { controller, done } = start(fake.connect, { onListening: held.onListening });
    await waitForCondition(() => held.started === 1);
    let finished = false;
    void done.then(() => {
      finished = true;
    });
    controller.abort();
    const settledWhileHeld = await waitForCondition(() => finished, { timeoutMs: 50 }).then(() => true, () => false);

    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(settledWhileHeld).toBe(false);
    held.releaseAll();
    await waitForCondition(() => finished);
    expect(held.started).toBe(1);
  });

  it('resolves firstListen once LISTEN is in place', async () => {
    const fake = fakeListenerConnection();
    const { controller, firstListen, done } = start(fake.connect);
    await firstListen;

    expect(fake.listened()).toEqual(['LISTEN alpha_change', 'LISTEN beta_change']);
    controller.abort();
    await done;
  });

  it('leaves no abort listener of its own on the signal once firstListen settles', async () => {
    const fake = fakeListenerConnection();
    const controller = new AbortController();
    const live = new Set<unknown>();
    spyOn(controller.signal, 'addEventListener').mockImplementation(((_type: string, listener: unknown) => {
      live.add(listener);
    }) as typeof controller.signal.addEventListener);
    spyOn(controller.signal, 'removeEventListener').mockImplementation(((_type: string, listener: unknown) => {
      live.delete(listener);
    }) as typeof controller.signal.removeEventListener);
    let connects = 0;
    const listener = listenWithReconnect({
      name: 'TestListener',
      channels: ['alpha_change'],
      connect: (handlers) => (++connects === 1 ? fake.connect(handlers) : new Promise(() => undefined)),
      onNotification: () => undefined,
      onListening: () => undefined,
      signal: controller.signal,
    });
    await listener.firstListen;
    await Promise.resolve();

    expect(live.size).toBe(1);
    fake.fail();
    await waitForCondition(() => connects === 2);
    expect(live.size).toBe(0);
  });

  it('rejects firstListen with an error the database answered with, and keeps retrying', async () => {
    const healthy = fakeListenerConnection();
    let attempts = 0;
    const { controller, firstListen, resyncs, done } = start((handlers) => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error('ECONNREFUSED')) : healthy.connect(handlers);
    });

    expect(await firstListen.then(() => 'listened', (err: unknown) => String(err))).toBe('Error: ECONNREFUSED');
    await waitForCondition(() => resyncs() === 1);
    controller.abort();
    await done;
  });

  it('firstListen waits while the database cannot be reached, and resolves once LISTEN is in place', async () => {
    const healthy = fakeListenerConnection();
    let attempts = 0;
    const { controller, firstListen, done } = start((handlers) => {
      attempts++;
      return attempts < 3 ? Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })) : healthy.connect(handlers);
    });

    await firstListen;
    expect(attempts).toBe(3);
    controller.abort();
    await done;
  });

  it('rejects firstListen on an abort while the connect is still pending', async () => {
    const { controller, firstListen } = start(() => new Promise(() => undefined));
    controller.abort();

    expect(await firstListen.then(() => 'listened', () => 'rejected')).toBe('rejected');
  });

  it('closes a connection that arrives after the abort, without listening on it', async () => {
    const fake = fakeListenerConnection();
    let hand: (() => void) | undefined;
    const { controller, resyncs, done } = start(
      (handlers) => new Promise((resolve) => { hand = () => resolve(fake.connect(handlers)); }),
    );
    controller.abort();
    hand!();
    await done;

    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(fake.listened()).toEqual([]);
    expect(resyncs()).toBe(0);
  });
});

const unused = { onNotification: () => undefined, onError: () => undefined };

describe('connectPooledListener', () => {
  function poolClient() {
    const client = Object.assign(new EventEmitter(), {
      query: mock(() => Promise.resolve({ rows: [] })),
      release: mock<(destroy?: boolean) => void>(() => undefined),
    });
    const pool = { connect: () => Promise.resolve(client as unknown as PoolClient) } as unknown as Pick<Pool, 'connect'>;
    return { client, pool };
  }

  it('destroys the connection on close and absorbs the errors a terminated connection still emits', async () => {
    const { client, pool } = poolClient();
    const seen: string[] = [];
    const connection = await connectPooledListener(pool, {
      onNotification: (message) => seen.push(message.channel),
      onError: (err) => seen.push(err.message),
    });
    client.emit('notification', { channel: 'alpha_change' });
    client.emit('error', new Error('terminating connection due to administrator command'));
    connection.close();
    client.emit('error', new Error('Connection terminated unexpectedly'));
    client.emit('notification', { channel: 'alpha_change' });

    expect(seen).toEqual(['alpha_change', 'terminating connection due to administrator command']);
    expect(client.release).toHaveBeenCalledWith(true);
  });

  it('runs queries on the pooled client', async () => {
    const { client, pool } = poolClient();
    const connection = await connectPooledListener(pool, unused);
    await connection.query('LISTEN alpha_change');
    expect(client.query).toHaveBeenCalledWith('LISTEN alpha_change');
  });
});

describe('SharedListener', () => {
  beforeEach(() => timeoutSpy.mockRestore());

  function setup() {
    const opened: FakeListenerConnection[] = [];
    const shared = new SharedListener((handlers) => {
      const fake = fakeListenerConnection();
      opened.push(fake);
      return fake.connect(handlers);
    });
    return { opened, shared };
  }

  it('opens one connection for callers that connect at the same time, and ends it with the last one', async () => {
    const { opened, shared } = setup();
    const [first, second] = await Promise.all([shared.connect(unused), shared.connect(unused)]);
    first.close();
    await Promise.resolve();
    expect(opened).toHaveLength(1);
    expect(opened[0].close).not.toHaveBeenCalled();

    second.close();
    await waitForCondition(() => opened[0].close.mock.calls.length === 1);
    await shared.connect(unused);
    expect(opened).toHaveLength(2);
  });

  it('stops passing notifications to a caller that closed', async () => {
    const { opened, shared } = setup();
    const seen: string[] = [];
    const [first] = await Promise.all(['first', 'second'].map((name) => shared.connect({ ...unused, onNotification: () => seen.push(name) })));
    opened[0].notify('alpha_change');
    first.close();
    opened[0].notify('alpha_change');

    expect(seen).toEqual(['first', 'second', 'second']);
  });

  it('tells every caller when the connection is lost, and gives the callers that come back a new one', async () => {
    const { opened, shared } = setup();
    const seen: string[] = [];
    const connections = await Promise.all([0, 1].map((i) => shared.connect({ ...unused, onError: (err) => seen.push(`${i} ${err.message}`) })));
    opened[0].fail(new Error('gone'));
    const again = await Promise.all([shared.connect(unused), shared.connect(unused)]);
    for (const connection of connections) connection.close();
    await waitForCondition(() => opened[0].close.mock.calls.length === 1);

    expect(seen).toEqual(['0 gone', '1 gone']);
    expect(opened).toHaveLength(2);
    expect(opened[1].close).not.toHaveBeenCalled();
    for (const connection of again) connection.close();
  });

  it('runs one query at a time', async () => {
    const { opened, shared } = setup();
    const [first, second] = await Promise.all([shared.connect(unused), shared.connect(unused)]);
    let finishFirst!: () => void;
    opened[0].query.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }));
    const one = first.query('LISTEN alpha_change');
    const two = second.query('LISTEN beta_change');
    await waitForCondition(() => opened[0].query.mock.calls.length > 0);
    expect(opened[0].listened()).toEqual(['LISTEN alpha_change']);

    finishFirst();
    await Promise.all([one, two]);
    expect(opened[0].listened()).toEqual(['LISTEN alpha_change', 'LISTEN beta_change']);
  });

  it('opens a new connection after a query failed', async () => {
    const { opened, shared } = setup();
    const connection = await shared.connect(unused);
    opened[0].query.mockImplementationOnce(() => Promise.reject(new Error('query failed')));
    expect(await connection.query('LISTEN alpha_change').catch(String)).toBe('Error: query failed');
    connection.close();
    await shared.connect(unused);

    expect(opened).toHaveLength(2);
  });

  it('tells every caller when the database does not answer a query, and does not wait for the ones behind it', async () => {
    jest.useFakeTimers();
    try {
      const { opened, shared } = setup();
      const seen: string[] = [];
      const [, second, third] = await Promise.all([
        shared.connect({ ...unused, onError: (err) => seen.push(err.message) }), shared.connect(unused), shared.connect(unused),
      ]);
      const asked = Promise.withResolvers<undefined>();
      opened[0].query.mockImplementation(() => {
        asked.resolve(undefined);
        return new Promise(() => undefined);
      });
      const results = Promise.all([second.query('LISTEN beta_change'), third.query('LISTEN gamma_change')].map((query) => query.catch(String)));
      await asked.promise;
      jest.advanceTimersByTime(QUERY_TIME_LIMIT_MS + 100);

      const message = 'The database did not answer within 5 seconds';
      expect(await results).toEqual([`Error: ${message}`, `Error: ${message}`]);
      expect(seen).toEqual([message]);
      expect(opened[0].listened()).toEqual(['LISTEN beta_change']);
      await shared.connect(unused);
      expect(opened).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('opens a new connection after the first could not be opened', async () => {
    const fake = fakeListenerConnection();
    const open = mock(fake.connect);
    open.mockImplementationOnce(() => Promise.reject(new Error('ECONNREFUSED')));
    const shared = new SharedListener(open);
    expect(await Promise.all([shared.connect(unused), shared.connect(unused)]).catch(String)).toBe('Error: ECONNREFUSED');

    await shared.connect(unused);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('ends the connection once on close, even while callers still hold it', async () => {
    const { opened, shared } = setup();
    const connection = await shared.connect(unused);
    shared.close();
    connection.close();
    await waitForCondition(() => opened[0].close.mock.calls.length > 0);

    expect(opened[0].close).toHaveBeenCalledTimes(1);
  });
});
