import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { connectPooledListener, type ListenerHandlers } from '@/lib/database/pg-listener';
import { EventEmitter } from 'node:events';
import { SettingsBroadcastService, type SettingsBroadcastServiceDeps } from '../settings-broadcast-service';
import type { SettingsWireMessage } from '@/types/settings';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { mockModule } from '@/lib/test/mock-module';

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

function setup<Scope = void>(deps: Omit<SettingsBroadcastServiceDeps<Scope>, 'connect'>) {
  const connections: FakeListenerConnection[] = [];
  const service = new SettingsBroadcastService<Scope>({
    connect: (handlers) => {
      const fake = fakeListenerConnection();
      connections.push(fake);
      return fake.connect(handlers);
    },
    ...deps,
  });
  const current = () => connections[connections.length - 1];
  return { service, connections, current };
}

describe('SettingsBroadcastService', () => {
  const stored = new Map<string, string>();
  let harness: ReturnType<typeof setup<void>>;

  beforeEach(() => {
    stored.clear();
    stored.set('theme', 'dark');
    harness = setup({
      loadAllSettings: () => Promise.resolve(new Map(stored)),
      loadSingleSetting: (key) => Promise.resolve(stored.get(key) ?? null),
    });
  });

  afterEach(async () => {
    await harness.service.stop();
  });

  it('listens on settings_change before it loads the settings it sends a new subscriber', async () => {
    let listenedAtLoad: string[] = [];
    const { service, current } = setup({
      loadAllSettings: () => {
        listenedAtLoad = current().listened();
        return Promise.resolve(new Map([['theme', 'dark']]));
      },
    });
    const received: SettingsWireMessage[] = [];
    service.subscribe((m) => received.push(m));
    await waitForCondition(() => received.length === 1);

    expect(listenedAtLoad).toEqual(['LISTEN settings_change']);
    expect(received).toEqual([{ type: 'init', settings: { theme: 'dark' } }]);
    await service.stop();
  });

  it('sends a change to every open subscriber', async () => {
    const { service, current, connections } = harness;
    const first: SettingsWireMessage[] = [];
    const second: SettingsWireMessage[] = [];
    service.subscribe((m) => first.push(m));
    await waitForCondition(() => first.length === 1);
    service.subscribe((m) => second.push(m));
    await waitForCondition(() => second.length === 1);

    stored.set('theme', 'light');
    current().notify('settings_change', 'theme');
    await waitForCondition(() => first.length === 2 && second.length === 2);

    const change = { type: 'change', key: 'theme', value: 'light' } as const;
    expect(first[1]).toEqual(change);
    expect(second[1]).toEqual(change);
    expect(connections).toHaveLength(1);
  });

  it('ignores NOTIFY on other channels', async () => {
    const { service, current } = harness;
    const received: SettingsWireMessage[] = [];
    service.subscribe((m) => received.push(m));
    await waitForCondition(() => received.length === 1);

    current().notify('other_channel', 'theme');
    current().notify('settings_change', 'theme');
    await waitForCondition(() => received.length === 2);

    expect(received[1]).toEqual({ type: 'change', key: 'theme', value: 'dark' });
  });

  it('closes the connection once the last subscriber leaves', async () => {
    const { service, current } = harness;
    const unsubscribe = service.subscribe(() => undefined);
    await waitForCondition(() => current()?.listened().length === 1);

    expect(current().close).not.toHaveBeenCalled();
    unsubscribe();
    expect(current().close).toHaveBeenCalledTimes(1);
  });

  it('sends every open subscriber the current settings after it listens again', async () => {
    const { service, connections } = harness;
    const received: SettingsWireMessage[] = [];
    service.subscribe((m) => received.push(m));
    await waitForCondition(() => received.length === 1);

    connections[0].fail();
    stored.set('theme', 'light');
    await waitForCondition(() => received.length === 2);

    expect(connections[1].listened()).toEqual(['LISTEN settings_change']);
    expect(received[1]).toEqual({ type: 'init', settings: { theme: 'light' } });
  });

  it('sends a change that arrives during the reload after the reloaded settings, so the reload cannot overwrite it', async () => {
    const loads: ((settings: Map<string, string>) => void)[] = [];
    let changeRead = false;
    const { service, connections } = setup({
      loadAllSettings: () => new Promise((resolve) => loads.push(resolve)),
      loadSingleSetting: () => Promise.resolve('light').finally(() => {
        changeRead = true;
      }),
    });
    const received: SettingsWireMessage[] = [];
    service.subscribe((m) => received.push(m));
    await waitForCondition(() => loads.length === 1);
    loads[0](new Map([['theme', 'dark']]));
    await waitForCondition(() => received.length === 1);

    connections[0].fail();
    await waitForCondition(() => loads.length === 2);
    connections[1].notify('settings_change', 'theme');
    await waitForCondition(() => changeRead);
    expect(received).toHaveLength(1);
    loads[1](new Map([['theme', 'dark']]));
    await waitForCondition(() => received.length === 3);

    expect(received.slice(1)).toEqual([
      { type: 'init', settings: { theme: 'dark' } },
      { type: 'change', key: 'theme', value: 'light' },
    ]);
    await service.stop();
  });
});

describe('SettingsBroadcastService with its default database wiring', () => {
  it('listens on a pooled connection and reads settings through the settings repository', async () => {
    timeoutSpy.mockRestore();
    const poolClient = Object.assign(new EventEmitter(), {
      query: mock((_sql: string) => Promise.resolve({ rows: [] })),
      release: mock(() => undefined),
    });
    const pool = { connect: mock(() => Promise.resolve(poolClient)) };
    const repoPools: unknown[] = [];
    void mock.module('@/lib/clients/database-client', () => ({
      databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => pool, listen: (handlers: ListenerHandlers) => connectPooledListener(pool as never, handlers) }) },
    }));
    mockModule<typeof import('@/lib/database/repositories/settings-repository')>('@/lib/database/repositories/settings-repository', (real) => ({
      ...real,
      SettingsRepository: class {
        constructor(p: unknown) {
          repoPools.push(p);
        }
        getAll = () => Promise.resolve(new Map([['theme', 'dark']]));
        get = (key: string) => Promise.resolve(key === 'theme' ? 'light' : null);
      },
    }));
    const service = new SettingsBroadcastService();
    const received: SettingsWireMessage[] = [];
    try {
      service.subscribe((m) => received.push(m), undefined);
      await waitForCondition(() => received.length > 0);

      expect(poolClient.query).toHaveBeenCalledWith('LISTEN settings_change');
      expect(received).toEqual([{ type: 'init', settings: { theme: 'dark' } }]);

      poolClient.emit('notification', { channel: 'settings_change', payload: 'theme' });
      await waitForCondition(() => received.length > 1);

      expect(received[1]).toEqual({ type: 'change', key: 'theme', value: 'light' });
      expect(repoPools).toEqual([pool, pool]);
    } finally {
      await service.stop();
    }
  });
});

describe('SettingsBroadcastService scoped by user', () => {
  const stored = new Map<number, Map<string, string>>();
  const reads: string[] = [];
  let harness: ReturnType<typeof setup<number>>;

  beforeEach(() => {
    stored.clear();
    reads.length = 0;
    stored.set(1, new Map([['general/use12HourTime', 'false']]));
    stored.set(2, new Map([['general/use12HourTime', 'true']]));
    harness = setup<number>({
      channel: 'user_settings_change',
      parseNotification: (payload) => {
        const [id, key] = payload.split(':');
        return id && key ? { scope: Number(id), key } : null;
      },
      loadAllSettings: (userId) => Promise.resolve(new Map(stored.get(userId))),
      loadSingleSetting: (key, userId) => {
        reads.push(`${userId}:${key}`);
        return Promise.resolve(stored.get(userId)?.get(key) ?? null);
      },
    });
  });

  afterEach(async () => {
    await harness.service.stop();
  });

  it("sends each subscriber its own user's init, listening on the user channel", async () => {
    const { service, current } = harness;
    const one: SettingsWireMessage[] = [];
    const two: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    service.subscribe((m) => two.push(m), 2);
    await waitForCondition(() => one.length > 0 && two.length > 0);

    expect(current().listened()).toEqual(['LISTEN user_settings_change']);
    expect(one).toEqual([{ type: 'init', settings: { 'general/use12HourTime': 'false' } }]);
    expect(two).toEqual([{ type: 'init', settings: { 'general/use12HourTime': 'true' } }]);
  });

  it("delivers a change to every tab of the user it names and to no other user's tab", async () => {
    const { service, current } = harness;
    const twoA: SettingsWireMessage[] = [];
    const twoB: SettingsWireMessage[] = [];
    const one: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    service.subscribe((m) => twoA.push(m), 2);
    service.subscribe((m) => twoB.push(m), 2);
    await waitForCondition(() => one.length > 0 && twoA.length > 0 && twoB.length > 0);

    stored.get(2)?.set('general/use12HourTime', 'false');
    current().notify('user_settings_change', '2:general/use12HourTime');
    current().notify('user_settings_change', 'garbage');
    await waitForCondition(() => twoA.length > 1 && twoB.length > 1);

    const change = { type: 'change', key: 'general/use12HourTime', value: 'false' } as const;
    expect(twoA[1]).toEqual(change);
    expect(twoB[1]).toEqual(change);
    expect(one).toHaveLength(1);
  });

  it('skips the database read for a change to a user with no open tab', async () => {
    const { service, current } = harness;
    const one: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    await waitForCondition(() => one.length > 0);

    current().notify('user_settings_change', '2:general/use12HourTime');
    current().notify('user_settings_change', '1:general/use12HourTime');
    await waitForCondition(() => one.length > 1);

    expect(reads).toEqual(['1:general/use12HourTime']);
  });

  it('resends each user only their own settings after it listens again', async () => {
    const { service, connections } = harness;
    const one: SettingsWireMessage[] = [];
    const two: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    service.subscribe((m) => two.push(m), 2);
    await waitForCondition(() => one.length > 0 && two.length > 0);

    stored.get(1)?.set('general/use12HourTime', 'true');
    stored.get(2)?.set('general/use12HourTime', 'false');
    stored.get(2)?.set('docker/showSparklines', 'false');
    connections[0].fail();
    await waitForCondition(() => one.length > 1 && two.length > 1);

    expect(one).toEqual([
      { type: 'init', settings: { 'general/use12HourTime': 'false' } },
      { type: 'init', settings: { 'general/use12HourTime': 'true' } },
    ]);
    expect(two).toEqual([
      { type: 'init', settings: { 'general/use12HourTime': 'true' } },
      { type: 'init', settings: { 'general/use12HourTime': 'false', 'docker/showSparklines': 'false' } },
    ]);
  });

  function flakyHarness(failLoad: (userId: number) => boolean) {
    return setup<number>({
      channel: 'user_settings_change',
      loadAllSettings: (userId) =>
        failLoad(userId)
          ? Promise.reject(new Error('timeout exceeded when trying to connect'))
          : Promise.resolve(new Map(stored.get(userId))),
    });
  }

  it('retries a failed resync after it listens again, so every user still gets their own settings', async () => {
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
    let failing = 0;
    const { service, connections } = flakyHarness((userId) => userId === 2 && failing-- > 0);
    const one: SettingsWireMessage[] = [];
    const two: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    service.subscribe((m) => two.push(m), 2);
    await waitForCondition(() => one.length > 0 && two.length > 0);

    failing = 2;
    stored.get(2)?.set('general/use12HourTime', 'false');
    connections[0].fail();
    await waitForCondition(() => two.length > 1);

    expect(two).toEqual([
      { type: 'init', settings: { 'general/use12HourTime': 'true' } },
      { type: 'init', settings: { 'general/use12HourTime': 'false' } },
    ]);
    expect(one.every((m) => m.type === 'init' && m.settings['general/use12HourTime'] === 'false')).toBe(true);
    expect(errorSpy.mock.calls.filter(([line]) => String(line).includes('Resync after LISTEN failed'))).toHaveLength(1);
    debugSpy.mockRestore();
    await service.stop();
  });

  it("fails a resync only once every user's load has finished, so its retry never overlaps a load", async () => {
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
    let runningLoadsOfTwo = 0;
    let overlapped = false;
    let failedOne = false;
    let releaseTwo: (() => void) | undefined;
    const two: SettingsWireMessage[] = [];
    let framesToTwoAtFailure: number | undefined;
    errorSpy.mockImplementation((line: unknown) => {
      if (!String(line).includes('Resync after LISTEN failed')) return;
      framesToTwoAtFailure ??= two.length;
      releaseTwo?.();
    });
    const { service, current } = setup<number>({
      channel: 'user_settings_change',
      parseNotification: (payload) => ({ scope: Number(payload), key: 'general/use12HourTime' }),
      loadSingleSetting: () => Promise.resolve('true'),
      loadAllSettings: async (userId) => {
        if (userId === 1 && !failedOne) {
          failedOne = true;
          current().notify('user_settings_change', '1');
          throw new Error('timeout exceeded when trying to connect');
        }
        if (userId === 2) {
          overlapped ||= runningLoadsOfTwo > 0;
          runningLoadsOfTwo++;
          if (releaseTwo === undefined) {
            await new Promise<void>((resolve) => {
              releaseTwo = resolve;
            });
          }
          runningLoadsOfTwo--;
        }
        return new Map(stored.get(userId));
      },
    });
    let changesToOne = 0;
    service.subscribe((m) => {
      if (m.type !== 'change') return;
      // Ten round trips give a resync that fails early time to log before user 2's load finishes.
      if (++changesToOne < 10) current().notify('user_settings_change', '1');
      else releaseTwo?.();
    }, 1);
    service.subscribe((m) => two.push(m), 2);
    await waitForCondition(() => two.length === 2);

    expect(framesToTwoAtFailure).toBe(1);
    expect(overlapped).toBe(false);
    debugSpy.mockRestore();
    await service.stop();
  });

  it("loads again for a tab whose first load failed, and sends it that user's settings", async () => {
    const debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
    let failing = 0;
    const { service } = flakyHarness((userId) => userId === 2 && failing-- > 0);
    const one: SettingsWireMessage[] = [];
    service.subscribe((m) => one.push(m), 1);
    await waitForCondition(() => one.length > 0);

    failing = 1;
    const two: SettingsWireMessage[] = [];
    service.subscribe((m) => two.push(m), 2);
    await waitForCondition(() => two.length > 0);

    expect(two).toEqual([{ type: 'init', settings: { 'general/use12HourTime': 'true' } }]);
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    debugSpy.mockRestore();
    await service.stop();
  });
});

describe('SettingsBroadcastService re-subscribe while connecting', () => {
  it('ends with one listening connection when a re-subscribe lands while the first connection is still being made', async () => {
    const fakes = [fakeListenerConnection(), fakeListenerConnection()];
    const handOut: (() => void)[] = [];
    const service = new SettingsBroadcastService({
      connect: (handlers) => {
        const fake = fakes[handOut.length];
        return new Promise((resolve) => handOut.push(() => resolve(fake.connect(handlers))));
      },
      loadAllSettings: () => Promise.resolve(new Map([['theme', 'dark']])),
      loadSingleSetting: () => Promise.resolve('light'),
    });

    service.subscribe(() => undefined)();
    const received: SettingsWireMessage[] = [];
    service.subscribe((m) => received.push(m));
    for (const hand of handOut) hand();
    await waitForCondition(() => received.length === 1);

    expect(fakes[0].close).toHaveBeenCalledTimes(1);
    expect(fakes[0].listened()).toEqual([]);
    expect(fakes[1].listened()).toEqual(['LISTEN settings_change']);
    await service.stop();
  });
});
