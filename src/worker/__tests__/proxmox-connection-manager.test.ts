import { describe, expect, it, mock, spyOn, beforeEach, afterEach } from 'bun:test';
import type { Pool } from 'pg';
import type { ProxmoxClient } from '@/lib/clients/proxmox-client';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { ProxmoxConnection } from '@/lib/config/proxmox-config';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { ProxmoxConnectionForWorker } from '@/lib/database/repositories/proxmox-connection-repository';
import type { ProxmoxCollectorStateWrite } from '@/lib/database/repositories/proxmox-state-repository';
import type { ProxmoxStateRepository } from '@/lib/database/repositories/proxmox-state-repository';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { fakePool } from '@/lib/test/fake-pool';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { ProxmoxCollector } from '../collectors/proxmox-collector';
import { encryptValue } from '@/lib/crypto/encrypted-value';
import { ProxmoxConnectionRepository } from '@/lib/database/repositories/proxmox-connection-repository';
import { ProxmoxRequestError } from '@/lib/clients/proxmox-client';
import { createProxmoxCollectorFactory, ProxmoxConnectionManager, startProxmoxCollection } from '../proxmox-connection-manager';

const workerConfig: WorkerConfig = {
  docker: { enabled: false },
  collection: { interval: 1000 },
  agents: { allowInsecurePlaintext: false },
};

const db = { id: 'test', getPool: () => ({}) } as unknown as DatabaseClient;

function connection(overrides: Partial<ProxmoxConnection> = {}): ProxmoxConnection {
  return {
    id: 1,
    name: 'homelab',
    host: 'pve.lan',
    port: 8006,
    tokenId: 'root@pam!hlm',
    tokenSecret: 'secret-1',
    allowSelfSignedCerts: true,
    ...overrides,
  };
}

/** A client whose poll stays in flight until the collector's signal aborts it. */
function hangingClient(polls: { started: number; aborted: number }): ProxmoxClient {
  return {
    getClusterSnapshot: (signal?: AbortSignal) => new Promise((_, reject) => {
      polls.started++;
      signal?.addEventListener('abort', () => {
        polls.aborted++;
        reject(signal.reason);
      }, { once: true });
    }),
  } as unknown as ProxmoxClient;
}

function idleDeps() {
  return { clientProvider: { getClient: () => hangingClient({ started: 0, aborted: 0 }) }, stateStore: { record: () => Promise.resolve() } };
}

function setup(initial: ProxmoxConnectionForWorker[]) {
  let saved = initial;
  const global = new AbortController();
  const created: { connection: ProxmoxConnection; collector: ProxmoxCollector; controller: AbortController }[] = [];
  const polls = { started: 0, aborted: 0 };
  const writes: ProxmoxCollectorStateWrite[] = [];
  const removeOrphanStates = mock(() => Promise.resolve());
  const unreadable: number[] = [];
  const recordKeyUnreadable = mock(async (saved: { id: number }) => { unreadable.push(saved.id); });
  const manager = new ProxmoxConnectionManager(
    global.signal,
    () => Promise.resolve(saved),
    (c, controller) => {
      const collector = new ProxmoxCollector(db, workerConfig, c, 10_000, {
        clientProvider: { getClient: () => hangingClient(polls) },
        stateStore: { record: (write) => { writes.push(write); return Promise.resolve(); } },
      }, controller);
      created.push({ connection: c, collector, controller });
      return collector;
    },
    { removeOrphanStates, recordKeyUnreadable },
  );
  return {
    manager,
    global,
    created,
    polls,
    writes,
    removeOrphanStates,
    recordKeyUnreadable,
    unreadable,
    save: (next: ProxmoxConnectionForWorker[]) => { saved = next; },
  };
}

function settingsOf(c: ProxmoxConnection) {
  return { id: c.id, name: c.name, host: c.host, port: c.port, tokenId: c.tokenId, allowSelfSignedCerts: c.allowSelfSignedCerts };
}
const row = (c: ProxmoxConnection): ProxmoxConnectionForWorker => ({ saved: settingsOf(c), connection: c });
const unreadableRow = (c: ProxmoxConnection): ProxmoxConnectionForWorker => ({ saved: settingsOf(c), connection: null });

describe('ProxmoxConnectionManager', () => {
  let infoSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    logSpy = spyOn(console, 'log').mockImplementation(() => undefined);
    infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    infoSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('runs one collector per saved connection', async () => {
    const t = setup([row(connection()), row(connection({ id: 2, host: 'pve2.lan' }))]);
    await t.manager.reconcile();

    expect(t.created.map((c) => c.connection.host)).toEqual(['pve.lan', 'pve2.lan']);
    expect(t.manager.collectors()).toHaveLength(2);
    await t.manager[Symbol.asyncDispose]();
  });

  it('stops a removed connection mid-poll at once, and clears the state it may have written', async () => {
    const t = setup([row(connection())]);
    await t.manager.reconcile();
    await waitForCondition(() => t.polls.started === 1);

    t.save([]);
    const started = performance.now();
    await t.manager.reconcile();

    expect(performance.now() - started).toBeLessThan(1000);
    expect(t.polls.aborted).toBe(1);
    expect(t.created[0].controller.signal.aborted).toBe(true);
    expect(t.manager.collectors()).toEqual([]);
    expect(t.removeOrphanStates).toHaveBeenCalledTimes(2);
    expect(t.writes).toEqual([]);
  });

  it('restarts the collector when the address, token or certificate setting changes', async () => {
    const t = setup([row(connection())]);
    await t.manager.reconcile();

    t.save([row(connection({ tokenSecret: 'secret-2' }))]);
    await t.manager.reconcile();

    expect(t.created).toHaveLength(2);
    expect(t.created[0].controller.signal.aborted).toBe(true);
    expect(t.created[1].connection.tokenSecret).toBe('secret-2');
    await t.manager[Symbol.asyncDispose]();
  });

  it('keeps the running collector through a rename', async () => {
    const t = setup([row(connection())]);
    await t.manager.reconcile();

    t.save([row(connection({ name: 'renamed' }))]);
    await t.manager.reconcile();

    expect(t.created).toHaveLength(1);
    expect(t.created[0].controller.signal.aborted).toBe(false);
    await t.manager[Symbol.asyncDispose]();
  });

  it('keeps the running collector through a secret re-encrypted under a new master key', async () => {
    const aesKey = () => crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const keys = new Map([['v1', await aesKey()], ['v2', await aesKey()]]);
    const stored = {
      id: 1, name: 'homelab', address: 'pve.lan', port: 8006, token_id: 'root@pam!hlm', allow_self_signed: true,
      token_secret_jwe: await encryptValue('secret-1', { activeKid: 'v1', keys }),
    };
    const pool = { query: () => Promise.resolve({ rows: [stored] }) } as unknown as Pool;
    const repo = new ProxmoxConnectionRepository(pool, { activeKid: 'v2', keys });
    const created: AbortController[] = [];
    const manager = new ProxmoxConnectionManager(new AbortController().signal, () => repo.listForWorker(), (c, controller) => {
      created.push(controller);
      return new ProxmoxCollector(db, workerConfig, c, 10_000, idleDeps(), controller);
    });
    await manager.reconcile();

    const before = stored.token_secret_jwe;
    stored.token_secret_jwe = await encryptValue('secret-1', { activeKid: 'v2', keys });
    expect(stored.token_secret_jwe).not.toBe(before);
    await manager.reconcile();

    expect(created).toHaveLength(1);
    expect(created[0].signal.aborted).toBe(false);
    await manager[Symbol.asyncDispose]();
  });

  it('keeps collecting when the stored secret cannot be decrypted with the keys this worker loaded', async () => {
    const t = setup([row(connection())]);
    await t.manager.reconcile();

    t.save([unreadableRow(connection())]);
    await t.manager.reconcile();

    expect(t.created).toHaveLength(1);
    expect(t.created[0].controller.signal.aborted).toBe(false);
    expect(t.unreadable).toEqual([]);
    await t.manager[Symbol.asyncDispose]();
  });

  it('records key_unreadable once for a connection it cannot decrypt and starts nothing for it', async () => {
    const t = setup([unreadableRow(connection())]);
    await t.manager.reconcile();
    await t.manager.reconcile();

    expect(t.created).toEqual([]);
    expect(t.unreadable).toEqual([1]);
  });

  it('marks again after an edit of an unreadable connection, and starts collecting once it decrypts', async () => {
    const t = setup([unreadableRow(connection())]);
    await t.manager.reconcile();
    t.save([unreadableRow(connection({ host: 'pve2.lan' }))]);
    await t.manager.reconcile();
    expect(t.unreadable).toEqual([1, 1]);

    t.save([row(connection({ host: 'pve2.lan' }))]);
    await t.manager.reconcile();
    expect(t.created.map((c) => c.connection.host)).toEqual(['pve2.lan']);
    await t.manager[Symbol.asyncDispose]();
  });

  it('stops a running collector whose edited connection it cannot decrypt, and marks it', async () => {
    const t = setup([row(connection())]);
    await t.manager.reconcile();

    t.save([unreadableRow(connection({ host: 'pve2.lan' }))]);
    await t.manager.reconcile();

    expect(t.created[0].controller.signal.aborted).toBe(true);
    expect(t.manager.collectors()).toEqual([]);
    expect(t.unreadable).toEqual([1]);
  });

  it('retries marking key_unreadable on the next pass when the write fails, and reports the failed pass', async () => {
    const t = setup([unreadableRow(connection())]);
    t.recordKeyUnreadable.mockImplementationOnce(() => Promise.reject(new Error('connection refused')));

    expect(await t.manager.reconcile()).toBe(false);
    expect(await t.manager.reconcile()).toBe(true);
    expect(t.recordKeyUnreadable).toHaveBeenCalledTimes(2);
    expect(t.unreadable).toEqual([1]);
  });

  it('keeps every collector when the connections cannot be listed', async () => {
    const global = new AbortController();
    let fail = false;
    const created: AbortController[] = [];
    const manager = new ProxmoxConnectionManager(
      global.signal,
      async () => {
        if (fail) throw new Error('relation "proxmox_connections" does not exist');
        return [row(connection())];
      },
      (c, controller) => {
        created.push(controller);
        return new ProxmoxCollector(db, workerConfig, c, 10_000, idleDeps(), controller);
      },
    );
    await manager.reconcile();
    fail = true;
    await manager.reconcile();

    expect(created).toHaveLength(1);
    expect(created[0].signal.aborted).toBe(false);
    await manager[Symbol.asyncDispose]();
  });

  it('starts nothing once the worker is shutting down', async () => {
    const t = setup([row(connection())]);
    t.global.abort();
    await t.manager.reconcile();

    expect(t.created).toEqual([]);
  });

  describe('periodic reconcile', () => {
    let timeoutSpy: ReturnType<typeof spyOn>;
    const delays: number[] = [];

    beforeEach(() => {
      delays.length = 0;
      const realSetTimeout = globalThis.setTimeout;
      timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
        delays.push(ms ?? 0);
        return realSetTimeout(fn, 0);
      }) as unknown as typeof setTimeout);
    });

    afterEach(() => {
      timeoutSpy.mockRestore();
    });

    it('stops a removed connection whose notify was lost, on the next pass', async () => {
      const t = setup([row(connection())]);
      await t.manager.reconcile();
      t.save([]);

      const loop = t.manager.runPeriodicReconcile(60_000, 5_000);
      await waitForCondition(() => t.manager.collectors().length === 0);

      expect(t.created[0].controller.signal.aborted).toBe(true);
      expect(delays).toContain(60_000);
      await t.manager[Symbol.asyncDispose]();
      await loop;
    });

    it('logs a listing that keeps failing once per outage', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      let fail = true;
      const manager = new ProxmoxConnectionManager(
        new AbortController().signal,
        () => (fail ? Promise.reject(new Error('timeout exceeded')) : Promise.resolve([])),
        () => { throw new Error('nothing to start'); },
      );
      for (const failing of [true, true, false, true, true]) {
        fail = failing;
        await manager.reconcile();
      }
      const logged = errorSpy.mock.calls;
      errorSpy.mockRestore();

      const line = ['[ProxmoxConnectionManager] listing Proxmox connections failed, trying again:', 'timeout exceeded'];
      expect(logged).toEqual([line, line]);
      await manager[Symbol.asyncDispose]();
    });

    it('retries after 5 seconds when listing fails, then goes back to once a minute', async () => {
      let fail = true;
      let listed = 0;
      const manager = new ProxmoxConnectionManager(new AbortController().signal, () => {
        listed++;
        if (fail) {
          fail = false;
          return Promise.reject(new Error('Connection terminated unexpectedly'));
        }
        return Promise.resolve([]);
      }, () => { throw new Error('nothing to start'); });

      const loop = manager.runPeriodicReconcile(60_000, 5_000, true);
      await waitForCondition(() => listed >= 3);
      await manager[Symbol.asyncDispose]();
      await loop;

      expect(delays.filter((ms) => ms >= 1000).slice(0, 3)).toEqual([60_000, 5_000, 60_000]);
    });

    it('ends when the worker shuts down', async () => {
      const t = setup([]);
      const loop = t.manager.runPeriodicReconcile(60_000, 5_000);
      t.global.abort();
      await loop;
    });
  });

  it('builds each collector with the state store and client provider it was given', async () => {
    const writes: ProxmoxCollectorStateWrite[] = [];
    const controller = new AbortController();
    const getClient = mock(() => ({
      getClusterSnapshot: () => Promise.reject(new ProxmoxRequestError('unreachable', '/cluster/status', 'Connection refused')),
    }) as unknown as ProxmoxClient);
    const factory = createProxmoxCollectorFactory(db, workerConfig, {
      clientProvider: { getClient },
      stateStore: { record: (write) => { writes.push(write); controller.abort(); return Promise.resolve(); } },
    }, () => 10_000);

    await factory(connection({ id: 7 }), controller).run();

    expect(getClient).toHaveBeenCalledWith(expect.objectContaining({ id: 7, host: 'pve.lan' }));
    expect(writes).toEqual([expect.objectContaining({ connectionId: '7', state: 'unreachable' })]);
  });
});

describe('startProxmoxCollection', () => {
  it('reads the saved connections with a time limit', async () => {
    const reads = mock<(sql: string) => void>();
    const pool = fakePool((sql) => {
      if (sql.includes('FROM proxmox_connections')) reads(sql);
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const controller = new AbortController();
    const stack = new AsyncDisposableStack();
    const states = { removeOrphans: () => Promise.resolve() } as unknown as ProxmoxStateRepository;

    await startProxmoxCollection(
      { getPool: () => pool } as unknown as DatabaseClient, workerConfig, { activeKid: 'v1', keys: new Map() }, states,
      () => 1000, controller.signal, stack, fakeListenerConnection().connect,
    );

    expect(reads).toHaveBeenCalledTimes(1);
    controller.abort();
    await stack.disposeAsync();
  });
});
