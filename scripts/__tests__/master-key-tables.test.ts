import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Pool } from 'pg';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import { decryptValue, encryptValue } from '@/lib/crypto/encrypted-value';
import { SETTING_PROBLEM_COPY } from '@/lib/errors/setting-problem-copy';
import { ProxmoxConnectionRepository } from '@/lib/database/repositories/proxmox-connection-repository';
import { ZfsNodeRepository } from '@/lib/database/repositories/zfs-node-repository';
import { TABLE_MIGRATIONS, ZFS_NODES, migrateAllTables, migrateTable } from '../master-key-tables';

async function aesKey(): Promise<CryptoKey> {
  return await crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const fixtures = {
  stack_secrets: (jwe: string) => ({ stack_name: 's', variable_name: 'v', ciphertext_jwe: jwe }),
  agent_keypairs: (jwe: string) => ({ host_name: 'h', private_jwk_jwe: jwe }),
  git_tokens: (jwe: string) => ({ id: 1, encrypted_token: jwe }),
  proxmox_connections: (jwe: string) => ({ id: 1, token_secret_jwe: jwe }),
  zfs_nodes: (jwe: string) => ({ id: 1, private_key_jwe: jwe }),
} as const;

describe('migrate-master-key', () => {
  test.each(['MASTER_KEY_FILE', 'MASTER_KEY_FILE_v1'])('does not print a key entered as %s', (name) => {
    const key = Buffer.alloc(32, 0xaa).toString('base64');
    const run = Bun.spawnSync([process.execPath, '--no-env-file', join(import.meta.dir, '../migrate-master-key.ts'), '--from', 'v1', '--to', 'v2'], {
      // Nothing listens on port 1, so a run that gets past the key still reaches no database.
      env: { PATH: process.env.PATH, POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '1', MASTER_KEY_v2: key, [name]: key },
    });
    const output = run.stdout.toString() + run.stderr.toString();
    expect(run.exitCode).toBe(1);
    expect(output).toContain(`${SETTING_PROBLEM_COPY.unreadableMasterKeyFile(name)} (ENOENT)`);
    expect(output).not.toContain(key);
  });

  test('re-encrypts each ZFS node key to the new kid, and the node repository still reads it', async () => {
    const v1 = await aesKey();
    const v2 = await aesKey();
    const oldRing: MasterKeyring = { activeKid: 'v1', keys: new Map([['v1', v1]]) };
    const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nnode key\n-----END OPENSSH PRIVATE KEY-----\n';
    const rows = [{ id: 4, private_key_jwe: await encryptValue(privateKey, oldRing) }];
    const updates: unknown[][] = [];
    const pool = {
      query: () => Promise.resolve({ rows }),
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (sql.startsWith('UPDATE')) updates.push(params ?? []);
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;

    const migrated = await migrateTable(pool, { fromKid: 'v1', toKid: 'v2', fromKey: v1, toKey: v2 }, ZFS_NODES);

    expect(migrated).toBe(1);
    const [newJwe, id] = updates[0] as [string, number];
    expect(id).toBe(4);
    const newRing: MasterKeyring = { activeKid: 'v2', keys: new Map([['v2', v2]]) };
    expect(await decryptValue(newJwe, newRing)).toBe(privateKey);

    const repoPool = {
      query: () => Promise.resolve({
        rows: [{
          id: 4, name: 'pve1', address: 'pve1.lan', port: 22, allowed_from: null, state: 'ok',
          host_key_fingerprint: 'SHA256:k', seen_host_key_fingerprint: null, last_success_at: null,
          username: 'hlm', private_key_jwe: newJwe,
        }],
      }),
    } as unknown as Pool;
    const [connection] = await new ZfsNodeRepository(repoPool, newRing).listCollectable();
    expect(connection.privateKey).toBe(privateKey);
  });

  test('re-encrypts the Proxmox token secret with the rest, and the worker still reads the same secret', async () => {
    const v1 = await aesKey();
    const v2 = await aesKey();
    const oldRing: MasterKeyring = { activeKid: 'v1', keys: new Map([['v1', v1]]) };
    const secret = '12345678-aaaa-bbbb-cccc-1234567890ab';
    const proxmoxRow = { id: 3, token_secret_jwe: await encryptValue(secret, oldRing) };
    const updates: { sql: string; params: unknown[] }[] = [];
    const pool = {
      query: (sql: string) => Promise.resolve({ rows: sql.includes('FROM proxmox_connections') ? [proxmoxRow] : [] }),
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          if (sql.trim().startsWith('UPDATE')) updates.push({ sql, params: params ?? [] });
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;

    const counts = await migrateAllTables(pool, { fromKid: 'v1', toKid: 'v2', fromKey: v1, toKey: v2 });

    expect(counts.proxmox_connections).toBe(1);
    const update = updates.find((u) => u.sql.includes('UPDATE proxmox_connections'));
    const [newJwe, id] = update!.params as [string, number];
    expect(id).toBe(3);
    const newRing: MasterKeyring = { activeKid: 'v2', keys: new Map([['v1', v1], ['v2', v2]]) };
    expect((JSON.parse(Buffer.from(newJwe.split('.')[0], 'base64url').toString()) as { kid: string }).kid).toBe('v2');

    const repoPool = {
      query: () => Promise.resolve({
        rows: [{ id: 3, name: 'homelab', address: 'pve.lan', port: 8006, token_id: 'root@pam!hlm', allow_self_signed: true, token_secret_jwe: newJwe }],
      }),
    } as unknown as Pool;
    const [forWorker] = await new ProxmoxConnectionRepository(repoPool, newRing).listForWorker();
    expect(forWorker.connection?.tokenSecret).toBe(secret);
    expect(await decryptValue(newJwe, newRing)).toBe(secret);
  });

  test('re-encrypts rows of every table under the old kid, skips other kids, and rolls back a row it cannot decrypt', async () => {
    const v1 = await aesKey();
    const v2 = await aesKey();
    const oldRing: MasterKeyring = { activeKid: 'v1', keys: new Map([['v1', v1]]) };
    const otherRing: MasterKeyring = { activeKid: 'v9', keys: new Map([['v9', await aesKey()]]) };
    const keys = { fromKid: 'v1', toKid: 'v2', fromKey: v1, toKey: v2 };

    for (const spec of TABLE_MIGRATIONS) {
      const make = fixtures[spec.table as keyof typeof fixtures];
      const rows = [make(await encryptValue('secret', oldRing)), make(await encryptValue('secret', otherRing))];
      const statements: string[] = [];
      const pool = {
        query: () => Promise.resolve({ rows }),
        connect: async () => ({
          query: async (sql: string) => {
            statements.push(sql.trim().split(/\s+/)[0]);
            return { rows: [] };
          },
          release: () => undefined,
        }),
      } as unknown as Pool;
      expect(await migrateTable(pool, keys, spec as never)).toBe(1);
      expect(statements).toEqual(['BEGIN', 'UPDATE', 'COMMIT']);
    }

    const broken = [{ id: 7, private_key_jwe: (await encryptValue('secret', oldRing)).replace(/\.[^.]+\.[^.]+$/, '.AAAA.AAAA') }];
    const statements: string[] = [];
    const pool = {
      query: () => Promise.resolve({ rows: broken }),
      connect: async () => ({
        query: async (sql: string) => {
          statements.push(sql);
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;
    await expect(migrateTable(pool, keys, ZFS_NODES)).rejects.toThrow('Failed to migrate zfs_nodes(7)');
    expect(statements).toEqual(['BEGIN', 'ROLLBACK']);
  });

  test('the CLI path re-encrypts the ZFS node keys along with every other table', async () => {
    const v1 = await aesKey();
    const v2 = await aesKey();
    const oldRing: MasterKeyring = { activeKid: 'v1', keys: new Map([['v1', v1]]) };
    const jwe = await encryptValue('node key', oldRing);
    const rowsByTable: Record<string, Record<string, unknown>[]> = {
      stack_secrets: [{ stack_name: 's', variable_name: 'v', ciphertext_jwe: jwe }],
      agent_keypairs: [{ host_name: 'h', private_jwk_jwe: jwe }],
      git_tokens: [{ id: 1, encrypted_token: jwe }],
      proxmox_connections: [{ id: 3, token_secret_jwe: jwe }],
      zfs_nodes: [{ id: 4, private_key_jwe: jwe }],
    };
    const updated: string[] = [];
    const pool = {
      query: (sql: string) => Promise.resolve({ rows: rowsByTable[/FROM (\w+)/.exec(sql)![1]] }),
      connect: async () => ({
        query: async (sql: string) => {
          const table = /^UPDATE (\w+)/.exec(sql.trim())?.[1];
          if (table) updated.push(table);
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;

    expect(await migrateAllTables(pool, { fromKid: 'v1', toKid: 'v2', fromKey: v1, toKey: v2 })).toEqual({
      stack_secrets: 1, agent_keypairs: 1, git_tokens: 1, proxmox_connections: 1, zfs_nodes: 1,
    });
    expect(updated).toContain('zfs_nodes');
  });

  test('stops at a row it cannot decrypt, keeps the rows already moved readable, and a re-run finishes the rest', async () => {
    const v1 = await aesKey();
    const v2 = await aesKey();
    const oldRing: MasterKeyring = { activeKid: 'v1', keys: new Map([['v1', v1]]) };
    const bothRing: MasterKeyring = { activeKid: 'v2', keys: new Map([['v1', v1], ['v2', v2]]) };
    const keys = { fromKid: 'v1', toKid: 'v2', fromKey: v1, toKey: v2 };
    const good = await encryptValue('secret', oldRing);
    const corrupt = good.replace(/\.[^.]+\.[^.]+$/, '.AAAA.AAAA');
    const store: Record<string, Record<string, unknown>[]> = {
      stack_secrets: [{ stack_name: 's', variable_name: 'v', ciphertext_jwe: good }],
      agent_keypairs: [{ host_name: 'h', private_jwk_jwe: good }],
      git_tokens: [{ id: 1, encrypted_token: corrupt }],
      proxmox_connections: [{ id: 3, token_secret_jwe: good }],
      zfs_nodes: [{ id: 4, private_key_jwe: good }],
    };
    const column: Record<string, string> = { stack_secrets: 'ciphertext_jwe', agent_keypairs: 'private_jwk_jwe', git_tokens: 'encrypted_token', proxmox_connections: 'token_secret_jwe', zfs_nodes: 'private_key_jwe' };
    const pool = {
      query: (sql: string) => Promise.resolve({ rows: store[/FROM (\w+)/.exec(sql)![1]] }),
      connect: async () => ({
        query: async (sql: string, params?: unknown[]) => {
          const table = /^UPDATE (\w+)/.exec(sql.trim())?.[1];
          if (table) store[table][0][column[table]] = params![0];
          return { rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as Pool;

    await expect(migrateAllTables(pool, keys)).rejects.toThrow('Failed to migrate git_tokens(1)');
    for (const table of ['stack_secrets', 'agent_keypairs']) {
      expect(await decryptValue(store[table][0][column[table]] as string, bothRing)).toBe('secret');
    }
    expect(store.proxmox_connections[0].token_secret_jwe).toBe(good);
    expect(store.zfs_nodes[0].private_key_jwe).toBe(good);

    store.git_tokens[0].encrypted_token = await encryptValue('token', oldRing);
    expect(await migrateAllTables(pool, keys)).toEqual({ stack_secrets: 0, agent_keypairs: 0, git_tokens: 1, proxmox_connections: 1, zfs_nodes: 1 });
    const newRing: MasterKeyring = { activeKid: 'v2', keys: new Map([['v2', v2]]) };
    expect(await decryptValue(store.zfs_nodes[0].private_key_jwe as string, newRing)).toBe('secret');
  });

  test('covers every encrypted column the app stores', () => {
    expect(TABLE_MIGRATIONS.map((migration) => migration.table)).toEqual(Object.keys(fixtures));
  });
});
