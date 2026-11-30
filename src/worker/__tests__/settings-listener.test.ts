import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { Client } from 'pg';
import type { DatabaseConfig } from '@/lib/clients/database-client';
import type { SettingsRepository } from '@/lib/database/repositories/settings-repository';
import { SETTINGS_KEYS } from '@/lib/constants/settings-keys';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { SettingsListener } from '../settings-listener';

const dbConfig: DatabaseConfig = {
  host: 'localhost',
  port: 5432,
  database: 'test',
  user: 'test',
  password: 'test',
  sslRejectUnauthorized: true,
};

const INTERVAL = SETTINGS_KEYS.proxmox.updateInterval;
const DEBUG = SETTINGS_KEYS.developer.dockerDebugLogging;

let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;

beforeEach(() => {
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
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

function setup(stored: Record<string, string | null>, connect?: () => Promise<FakeListenerConnection['connection']>) {
  const controller = new AbortController();
  const applied: [string, string | null][] = [];
  const connections: FakeListenerConnection[] = [];
  const repo = { get: mock((key: string) => Promise.resolve(stored[key] ?? null)) };
  const listener = new SettingsListener(
    dbConfig,
    repo as unknown as SettingsRepository,
    [INTERVAL, DEBUG],
    (key, value) => applied.push([key, value]),
    controller.signal,
    connect ?? (() => {
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    }),
  );
  return { controller, listener, applied, connections, repo };
}

describe('SettingsListener', () => {
  it('listens on settings_change, then applies every watched key before start resolves', async () => {
    const { listener, applied, connections } = setup({ [INTERVAL]: '10', [DEBUG]: 'true' });
    await listener.start();

    expect(connections[0].listened()).toEqual(['LISTEN settings_change']);
    expect(applied).toEqual([[INTERVAL, '10'], [DEBUG, 'true']]);
    await listener[Symbol.asyncDispose]();
  });

  it('applies a change to a watched key with the value it reads, and ignores other keys', async () => {
    const stored: Record<string, string | null> = { [INTERVAL]: '10' };
    const { listener, applied, connections, repo } = setup(stored);
    await listener.start();
    applied.length = 0;

    stored[INTERVAL] = '30';
    connections[0].notify('settings_change', 'general/theme');
    connections[0].notify('settings_change', INTERVAL);
    await waitForCondition(() => applied.length === 1);

    expect(applied).toEqual([[INTERVAL, '30']]);
    expect(repo.get.mock.calls.map(([key]) => key)).not.toContain('general/theme');
    await listener[Symbol.asyncDispose]();
  });

  it('applies the Proxmox update interval changed after the database came back', async () => {
    const stored: Record<string, string | null> = { [INTERVAL]: '10' };
    const { listener, applied, connections } = setup(stored);
    await listener.start();

    connections[0].fail(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
    await waitForCondition(() => connections[1]?.listened().length === 1);
    await waitForCondition(() => applied.length === 4);
    applied.length = 0;
    stored[INTERVAL] = '60';
    connections[1].notify('settings_change', INTERVAL);
    await waitForCondition(() => applied.length === 1);

    expect(applied).toEqual([[INTERVAL, '60']]);
    await listener[Symbol.asyncDispose]();
  });

  it('reads every watched key again after it reconnects, so a change made while it was down applies', async () => {
    const stored: Record<string, string | null> = { [INTERVAL]: '10', [DEBUG]: 'false' };
    const { listener, applied, connections } = setup(stored);
    await listener.start();
    applied.length = 0;

    connections[0].fail();
    stored[INTERVAL] = '45';
    await waitForCondition(() => applied.length === 2);

    expect(applied).toEqual([[INTERVAL, '45'], [DEBUG, 'false']]);
    await listener[Symbol.asyncDispose]();
  });

  it('applies a change that arrives during the reread after the reread', async () => {
    const stored: Record<string, string | null> = { [INTERVAL]: '10', [DEBUG]: 'false' };
    const { listener, applied, connections, repo } = setup(stored);
    await listener.start();
    applied.length = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    repo.get.mockImplementationOnce(async (key: string) => {
      const value = stored[key] ?? null;
      await held;
      return value;
    });

    connections[0].fail();
    await waitForCondition(() => connections[1]?.listened().length === 1 && repo.get.mock.calls.length === 3);
    stored[INTERVAL] = '90';
    connections[1].notify('settings_change', INTERVAL);
    release();
    await waitForCondition(() => applied.length === 3);

    expect(applied).toEqual([[INTERVAL, '10'], [DEBUG, 'false'], [INTERVAL, '90']]);
    await listener[Symbol.asyncDispose]();
  });

  it('keeps the current value of a key it cannot read, and reads every key again with backoff', async () => {
    const held = holdBackoffTimers();
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
    const { listener, applied, repo } = setup({ [INTERVAL]: '30', [DEBUG]: 'true' });
    repo.get.mockImplementationOnce(() => Promise.reject(new Error('db down')));
    await listener.start();

    expect(applied).toEqual([[DEBUG, 'true']]);
    await waitForCondition(() => held.length === 1);
    expect(errorSpy.mock.calls).toEqual([
      [`[SettingsListener] Resync after LISTEN failed, retrying: Could not read ${INTERVAL}, keeping the current values: db down`],
    ]);
    held[0].fire();
    await waitForCondition(() => applied.length === 3);

    expect(applied).toEqual([[DEBUG, 'true'], [INTERVAL, '30'], [DEBUG, 'true']]);
    expect(held.map(({ ms }) => ms)).toEqual([500]);
    await listener[Symbol.asyncDispose]();
    debugSpy.mockRestore();
  });

  it('logs a key it cannot read after a change and keeps its value, without a retry', async () => {
    const held = holdBackoffTimers();
    const { listener, applied, connections, repo } = setup({ [INTERVAL]: '30' });
    await listener.start();
    applied.length = 0;
    repo.get.mockImplementationOnce(() => Promise.reject(new Error('db down')));

    connections[0].notify('settings_change', INTERVAL);
    await waitForCondition(() => errorSpy.mock.calls.length === 1);

    expect(errorSpy.mock.calls[0]).toEqual([`[SettingsListener] Could not read ${INTERVAL}, keeping its current value:`, 'db down']);
    expect(applied).toEqual([]);
    expect(held).toEqual([]);
    await listener[Symbol.asyncDispose]();
  });

  it('rejects start when the first attempt fails', async () => {
    const { listener } = setup({}, () => Promise.reject(new Error('ECONNREFUSED')));

    expect(await listener.start().then(() => 'started', (err: unknown) => String(err))).toBe('Error: ECONNREFUSED');
    await listener[Symbol.asyncDispose]();
  });

  it('stops on shutdown while it waits to reconnect, without another attempt', async () => {
    timeoutSpy.mockRestore();
    let attempts = 0;
    const fake = fakeListenerConnection();
    const { controller, listener } = setup({}, () => {
      attempts++;
      return attempts === 1 ? Promise.resolve(fake.connection) : Promise.reject(new Error('ECONNREFUSED'));
    });
    await listener.start();

    fake.fail();
    await waitForCondition(() => attempts === 2);
    controller.abort();
    await listener[Symbol.asyncDispose]();

    expect(attempts).toBe(2);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('closes its connection on the shutdown signal alone', async () => {
    const { controller, listener, connections, repo } = setup({});
    await listener.start();
    const readsBefore = repo.get.mock.calls.length;

    controller.abort();
    expect(connections[0].close).toHaveBeenCalledTimes(1);
    connections[0].notify('settings_change', INTERVAL);
    expect(repo.get.mock.calls.length).toBe(readsBefore);
    await listener[Symbol.asyncDispose]();
  });

  it('stops reconnecting on the shutdown signal alone while it waits to reconnect', async () => {
    timeoutSpy.mockRestore();
    const backoffs: (() => void)[] = [];
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms >= 500) backoffs.push(fn);
      else queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    let attempts = 0;
    const fake = fakeListenerConnection();
    const { controller, listener } = setup({}, () => {
      attempts++;
      return attempts === 1 ? Promise.resolve(fake.connection) : new Promise(() => undefined);
    });
    await listener.start();
    fake.fail();
    await waitForCondition(() => backoffs.length === 1);

    controller.abort();
    backoffs[0]();
    const reconnected = await waitForCondition(() => attempts > 1, { timeoutMs: 50 }).then(() => true, () => false);

    expect(reconnected).toBe(false);
    await listener[Symbol.asyncDispose]();
  });

  it('resolves start without an error when shutdown lands while it is still connecting', async () => {
    let connecting!: (connection: FakeListenerConnection['connection']) => void;
    const fake = fakeListenerConnection();
    const { controller, listener, applied } = setup(
      { [INTERVAL]: '1000' },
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
    expect(applied).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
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
      const listener = new SettingsListener(
        { ...dbConfig, ssl: true, sslRejectUnauthorized: true },
        { get: () => Promise.resolve(null) } as unknown as SettingsRepository,
        [INTERVAL],
        () => undefined,
        new AbortController().signal,
      );
      await listener.start().catch(() => undefined);
      await listener[Symbol.asyncDispose]();
    } finally {
      connectSpy.mockRestore();
    }

    expect(seen).toEqual([{ rejectUnauthorized: true }]);
    expect(timeouts).toEqual([5000]);
  });
});
