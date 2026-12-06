import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { Client } from 'pg';
import type { DatabaseConfig } from '@/lib/clients/database-client';
import type { HostChangePayload } from '@/lib/database/repositories/host-repository';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { HostsListener } from '../hosts-listener';

const dbConfig: DatabaseConfig = {
  host: 'localhost',
  port: 5432,
  database: 'test',
  user: 'test',
  password: 'test',
  sslRejectUnauthorized: true,
};

let delays: number[];
let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;

beforeEach(() => {
  delays = [];
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms !== undefined && ms >= 500) delays.push(ms);
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
  infoSpy.mockRestore();
});

function setup(connect?: () => Promise<FakeListenerConnection['connection']>, channel?: string) {
  const controller = new AbortController();
  const changes: (HostChangePayload | null)[] = [];
  const connections: FakeListenerConnection[] = [];
  let attempts = 0;
  const listener = new HostsListener(
    dbConfig,
    (payload) => {
      changes.push(payload);
    },
    controller.signal,
    channel,
    connect ?? (() => {
      attempts++;
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    }),
  );
  return { controller, listener, changes, connections, attempts: () => attempts };
}

describe('HostsListener', () => {
  it('has LISTEN on managed_hosts_change in place once start resolves, with no reconcile of its own', async () => {
    const { listener, connections, changes } = setup();
    await listener.start();

    expect(connections[0].listened()).toEqual(['LISTEN managed_hosts_change']);
    expect(changes).toEqual([]);
    await listener[Symbol.asyncDispose]();
  });

  it('listens on the channel it is given', async () => {
    const { listener, connections } = setup(undefined, 'proxmox_connections_change');
    await listener.start();

    expect(connections[0].listened()).toEqual(['LISTEN proxmox_connections_change']);
    await listener[Symbol.asyncDispose]();
  });

  it('passes a well-formed payload on, and null for a malformed or unknown one', async () => {
    const { listener, connections, changes } = setup();
    await listener.start();

    connections[0].notify('managed_hosts_change', JSON.stringify({ op: 'add', name: 'newhost' }));
    connections[0].notify('managed_hosts_change', 'not json');
    connections[0].notify('managed_hosts_change', JSON.stringify({ op: 'rename', name: 'x' }));
    connections[0].notify('managed_hosts_change');
    await waitForCondition(() => changes.length === 4);

    expect(changes).toEqual([{ op: 'add', name: 'newhost' }, null, null, null]);
    await listener[Symbol.asyncDispose]();
  });

  it('logs and swallows an error thrown by the handler', async () => {
    const controller = new AbortController();
    const fake = fakeListenerConnection();
    const handler = mock(() => {
      throw new Error('reconcile failed');
    });
    const listener = new HostsListener(dbConfig, handler, controller.signal, undefined, () => Promise.resolve(fake.connection));
    await listener.start();

    fake.notify('managed_hosts_change', JSON.stringify({ op: 'remove', name: 'old' }));
    await waitForCondition(() => errorSpy.mock.calls.length === 1);

    expect(errorSpy.mock.calls[0]).toEqual(['[HostsListener] onChange failed:', 'reconcile failed']);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([]);
    await listener[Symbol.asyncDispose]();
  });

  it('retries a reconcile that fails after a reconnect, so a host added while it was down still gets its collectors', async () => {
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
    const controller = new AbortController();
    const connections = [fakeListenerConnection(), fakeListenerConnection()];
    const queue = [...connections];
    const payloads: (HostChangePayload | null)[] = [];
    const handler = mock((payload: HostChangePayload | null) => {
      payloads.push(payload);
      if (payloads.length === 1) throw new Error('Could not list the managed hosts: timeout');
    });
    const listener = new HostsListener(dbConfig, handler, controller.signal, undefined, () => Promise.resolve(queue.shift()!.connection));
    await listener.start();

    connections[0].fail();
    await waitForCondition(() => payloads.length === 2);

    expect(payloads).toEqual([null, null]);
    expect(delays).toEqual([500, 500]);
    expect(errorSpy.mock.calls.slice(1)).toEqual([
      ['[HostsListener managed_hosts_change] Resync after LISTEN failed, retrying: Could not list the managed hosts: timeout'],
    ]);
    await listener[Symbol.asyncDispose]();
    debugSpy.mockRestore();
  });

  it('rejects start when the first attempt fails', async () => {
    const { listener } = setup(() => Promise.reject(new Error('ECONNREFUSED')));

    expect(await listener.start().then(() => 'started', (err: unknown) => String(err))).toBe('Error: ECONNREFUSED');
    await listener[Symbol.asyncDispose]();
  });

  it('resolves start without an error when shutdown lands while it is still connecting', async () => {
    let connecting!: (connection: FakeListenerConnection['connection']) => void;
    const fake = fakeListenerConnection();
    const { controller, listener, changes } = setup(
      () => new Promise((resolve) => {
        connecting = resolve;
      }),
    );
    const started = listener.start().then(() => 'started', (err: unknown) => String(err));
    await waitForCondition(() => connecting !== undefined);
    controller.abort(new DOMException('Shutdown', 'AbortError'));
    connecting(fake.connection);

    expect(await started).toBe('started');
    await listener[Symbol.asyncDispose]();
    expect(fake.listened()).toEqual([]);
    expect(fake.close).toHaveBeenCalledTimes(1);
    expect(changes).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('reconciles after it reconnects, so a host added while the connection was down gets its collectors', async () => {
    let attempts = 0;
    const connections: FakeListenerConnection[] = [];
    const { listener, changes } = setup(() => {
      attempts++;
      if (attempts === 2 || attempts === 3) return Promise.reject(new Error('ECONNREFUSED'));
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    });
    await listener.start();

    connections[0].fail(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
    await waitForCondition(() => changes.length === 1);

    expect(changes).toEqual([null]);
    expect(connections[1].listened()).toEqual(['LISTEN managed_hosts_change']);
    expect(delays).toEqual([500, 1000, 2000]);
    await listener[Symbol.asyncDispose]();
  });

  it('stops on shutdown while it waits to reconnect, without another attempt', async () => {
    timeoutSpy.mockRestore();
    let attempts = 0;
    const fake = fakeListenerConnection();
    const { controller, listener, changes } = setup(() => {
      attempts++;
      return attempts === 1 ? Promise.resolve(fake.connection) : Promise.reject(new Error('ECONNREFUSED'));
    });
    await listener.start();

    fake.fail();
    await waitForCondition(() => attempts === 2);
    controller.abort();
    await listener[Symbol.asyncDispose]();

    expect(attempts).toBe(2);
    expect(changes).toEqual([]);
  });

  it('closes the connection on shutdown', async () => {
    const { controller, listener, connections } = setup();
    await listener.start();

    controller.abort();
    expect(connections[0].close).toHaveBeenCalledTimes(1);
    await listener[Symbol.asyncDispose]();
  });

  it('connects with the configured SSL settings and a 5 s connect timeout', async () => {
    timeoutSpy.mockRestore();
    const seen: unknown[] = [];
    const timeouts: unknown[] = [];
    const connectSpy = spyOn(Client.prototype, 'connect').mockImplementation(function (
      this: { connectionParameters: { ssl: unknown }; _connectionTimeoutMillis: unknown },
    ) {
      seen.push(this.connectionParameters.ssl);
      timeouts.push(this._connectionTimeoutMillis);
      return Promise.reject(new Error('ECONNREFUSED'));
    } as never);
    try {
      for (const config of [{ ...dbConfig, ssl: true, sslRejectUnauthorized: false }, dbConfig]) {
        const listener = new HostsListener(config, () => undefined, new AbortController().signal);
        await listener.start().catch(() => undefined);
        await listener[Symbol.asyncDispose]();
      }
    } finally {
      connectSpy.mockRestore();
    }

    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ rejectUnauthorized: false });
    expect(seen[1]).toBeFalsy();
    expect(timeouts).toEqual([5000, 5000]);
  });
});
