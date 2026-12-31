import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { Pool } from 'pg';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import { encryptValue } from '@/lib/crypto/encrypted-value';
import { ZFS_NODES_NOTIFY_CHANNEL } from '@/lib/database/repositories/zfs-node-repository';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { FakeZfsTransport } from '@/lib/test/fake-zfs-ssh';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { startZfsNodeCollection } from '../zfs-node-wiring';


const LISTENER_FIRST_RETRY_MS = 500;

let keyring: MasterKeyring;
let privateKeyJwe: string;
let timeoutSpy: { mockRestore: () => void };
let errorSpy: { mockRestore: () => void };
let infoSpy: { mockRestore: () => void };

beforeAll(async () => {
  const key = await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  keyring = { activeKid: 'v1', keys: new Map([['v1', key]]) };
  privateKeyJwe = await encryptValue('node private key', keyring);
});

beforeEach(() => {
  const realSetTimeout = globalThis.setTimeout;
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === LISTENER_FIRST_RETRY_MS) {
      queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(fn, ms);
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
  infoSpy.mockRestore();
});

function row(id: number, name: string) {
  return {
    id,
    name,
    address: `${name}.lan`,
    port: 22,
    allowed_from: null,
    state: 'ok',
    host_key_fingerprint: 'SHA256:node-key',
    seen_host_key_fingerprint: null,
    last_success_at: null,
    username: 'hlm',
    private_key_jwe: privateKeyJwe,
  };
}

async function start({ failedReads = 0 } = {}) {
  let rows = [row(1, 'pve1'), row(2, 'pve2')];
  const pool = {
    query: (sql: string) => {
      if (!sql.includes('private_key_jwe FROM zfs_nodes')) return Promise.resolve({ rows: [], rowCount: 0 });
      if (failedReads-- > 0) return Promise.reject(new Error('timeout exceeded'));
      return Promise.resolve({ rows, rowCount: rows.length });
    },
  } as unknown as Pool;
  const transport = new FakeZfsTransport({ connectHangs: true });
  const connections: FakeListenerConnection[] = [];
  const controller = new AbortController();
  const stack = new AsyncDisposableStack();
  const db = { getPool: () => pool } as unknown as DatabaseClient;
  const manager = await startZfsNodeCollection(db, keyring, controller.signal, stack, {
    transport,
    connectListener: () => {
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    },
  });
  const sessionFor = (name: string) => transport.attempts.filter((attempt) => attempt.target.host === `${name}.lan`);
  const running = (name: string) => sessionFor(name).some((attempt) => !attempt.options.signal?.aborted);
  return {
    manager,
    connections,
    running,
    setRows: (next: ReturnType<typeof row>[]) => {
      rows = next;
    },
    stop: async () => {
      controller.abort();
      await stack.disposeAsync();
    },
  };
}

describe('startZfsNodeCollection', () => {
  test('listens on the ZFS nodes channel and starts a collector per node', async () => {
    const s = await start();

    expect(s.connections[0].listened()).toEqual([`LISTEN ${ZFS_NODES_NOTIFY_CHANNEL}`]);
    await waitForCondition(() => s.running('pve1') && s.running('pve2'));
    await s.stop();
  });

  test('starts the collectors once the nodes can be read, when the first reads fail', async () => {
    const s = await start({ failedReads: 2 });

    await waitForCondition(() => s.running('pve1') && s.running('pve2'));
    await s.stop();
  });

  test('a notify on the ZFS nodes channel stops a removed node and starts an added one', async () => {
    const s = await start();
    await waitForCondition(() => s.running('pve1') && s.running('pve2'));

    s.setRows([row(2, 'pve2'), row(3, 'pve3')]);
    s.connections[0].notify(ZFS_NODES_NOTIFY_CHANNEL, JSON.stringify({ op: 'remove', name: 'pve1' }));

    await waitForCondition(() => !s.running('pve1') && s.running('pve3'));
    expect(s.running('pve2')).toBe(true);
    expect(s.manager.nodeNames().sort()).toEqual(['ZfsNodeCollector(pve2)', 'ZfsNodeCollector(pve3)']);
    await s.stop();
  });

  test('after the listener reconnects, a full reconcile picks up changes made while it was down', async () => {
    const s = await start();
    await waitForCondition(() => s.running('pve1') && s.running('pve2'));

    s.setRows([row(2, 'pve2'), row(3, 'pve3')]);
    s.connections[0].fail();

    await waitForCondition(() => s.connections.length === 2 && !s.running('pve1') && s.running('pve3'));
    expect(s.connections[1].listened()).toEqual([`LISTEN ${ZFS_NODES_NOTIFY_CHANNEL}`]);
    expect(s.manager.nodeNames().sort()).toEqual(['ZfsNodeCollector(pve2)', 'ZfsNodeCollector(pve3)']);
    await s.stop();
  });
});
