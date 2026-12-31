import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import type * as databaseClientModule from '@/lib/clients/database-client';
import type { HostChangePayload } from '@/lib/database/repositories/host-repository';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { HostsListener } from '../hosts-listener';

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
  it('listens on the connection that all listeners of the process share', async () => {
    const controller = new AbortController();
    const fake = fakeListenerConnection();
    mockModule<typeof databaseClientModule>('@/lib/clients/database-client', (real) => ({
      ...real,
      databaseConnectionManager: { getClient: () => Promise.resolve({ listen: () => Promise.resolve(fake.connection) }) },
    }));
    const listener = new HostsListener(() => undefined, controller.signal);
    // Without the abort, a listener that cannot connect retries forever, because the timers of this file fire at once.
    await listener.start().finally(() => controller.abort());

    expect(fake.listened()).toEqual(['LISTEN managed_hosts_change']);
    await listener[Symbol.asyncDispose]();
  });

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

  it('runs the handler again when it fails on a notify, until it works', async () => {
    const controller = new AbortController();
    const fake = fakeListenerConnection();
    const payloads: (HostChangePayload | null)[] = [];
    const listener = new HostsListener((payload) => {
      payloads.push(payload);
      if (payloads.length < 3) throw new Error('reconcile failed');
    }, controller.signal, undefined, () => Promise.resolve(fake.connection));
    await listener.start();

    fake.notify('managed_hosts_change', JSON.stringify({ op: 'add', name: 'new' }));
    await waitForCondition(() => payloads.length === 3);

    expect(payloads).toEqual([{ op: 'add', name: 'new' }, null, null]);
    expect(errorSpy.mock.calls[0]).toEqual(['[HostsListener] onChange failed, trying again:', 'reconcile failed']);
    expect(delays).toEqual([500]);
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
    const listener = new HostsListener(handler, controller.signal, undefined, () => Promise.resolve(queue.shift()!.connection));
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
});
