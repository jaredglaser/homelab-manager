import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runMigrations, MIGRATIONS_ADVISORY_LOCK_KEY } from '@/lib/database/migrate';
import { isDatabaseAway } from '@/lib/database/database-away';
import type { DatabaseClient } from '@/lib/clients/database-client';

const migrationFiles = readdirSync(join(import.meta.dir, '..', '..', '..', '..', 'migrations'))
  .filter((file) => file.endsWith('.sql'))
  .sort();

interface QueryCall {
  text: string;
  values?: unknown[];
}

interface FakeClient {
  calls: QueryCall[];
  releases: (boolean | undefined)[];
  listeners: Set<(notice: { message?: string }) => void>;
  errorListeners: number;
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  on(event: 'notice' | 'error', listener: (notice: { message?: string }) => void): void;
  off(event: 'notice' | 'error', listener: (notice: { message?: string }) => void): void;
  release(destroy?: boolean): void;
}

function createFakeClient(
  handler: (text: string, values?: unknown[]) => { rows: unknown[] } | undefined,
): FakeClient {
  const client: FakeClient = {
    calls: [],
    releases: [],
    listeners: new Set(),
    errorListeners: 0,
    on(event, listener) {
      if (event === 'error') client.errorListeners += 1;
      else client.listeners.add(listener);
    },
    off(event, listener) {
      if (event === 'error') client.errorListeners -= 1;
      else client.listeners.delete(listener);
    },
    async query(text: string, values?: unknown[]) {
      client.calls.push({ text, values });
      return handler(text, values) ?? { rows: [] };
    },
    release(destroy) {
      client.releases.push(destroy);
    },
  };
  return client;
}

function createFakeDb(client: FakeClient): DatabaseClient {
  return {
    getPool: () => ({ connect: async () => client }),
  } as unknown as DatabaseClient;
}

describe('runMigrations', () => {
  let logSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;
  let infoSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  test('takes the advisory lock on a connection that PostgreSQL probes, and releases it last on the same connection', async () => {
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) return { rows: [{ applied: 1 }] };
      return undefined;
    });

    await runMigrations(createFakeDb(client));

    expect(client.calls[0].text).toContain('SET tcp_keepalives_idle');
    expect(client.calls[1]).toEqual({
      text: 'SELECT pg_advisory_lock($1)',
      values: [MIGRATIONS_ADVISORY_LOCK_KEY],
    });
    expect(client.calls[client.calls.length - 1]).toEqual({
      text: 'SELECT pg_advisory_unlock($1)',
      values: [MIGRATIONS_ADVISORY_LOCK_KEY],
    });
    expect(client.releases).toEqual([undefined]);
    expect(client.errorListeners).toBe(0);
  });

  test('skips already-applied migrations without opening transactions', async () => {
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) return { rows: [{ applied: 1 }] };
      return undefined;
    });

    await runMigrations(createFakeDb(client));

    const texts = client.calls.map((c) => c.text);
    expect(texts).not.toContain('BEGIN');
    expect(texts.filter((t) => t.startsWith('SELECT name FROM migrations'))).toHaveLength(
      migrationFiles.length,
    );
  });

  test('applies a pending migration inside a transaction and records it', async () => {
    let pendingChecks = 0;
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) {
        pendingChecks += 1;
        // First file is pending, the rest already applied.
        return pendingChecks === 1 ? { rows: [] } : { rows: [{ applied: 1 }] };
      }
      return undefined;
    });

    await runMigrations(createFakeDb(client));

    const texts = client.calls.map((c) => c.text);
    const beginIdx = texts.indexOf('BEGIN');
    const commitIdx = texts.indexOf('COMMIT');
    const insertIdx = texts.findIndex((t) => t.startsWith('INSERT INTO migrations'));
    expect(beginIdx).toBeGreaterThan(0);
    expect(insertIdx).toBeGreaterThan(beginIdx);
    expect(commitIdx).toBeGreaterThan(insertIdx);
    expect(client.calls[insertIdx].values).toEqual([migrationFiles[0]]);
  });

  test('closes the connection on failure, which rolls back and gives the lock back, and logs the migration that failed', async () => {
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) return { rows: [] };
      if (text.startsWith('INSERT INTO migrations')) throw new Error('insert failed');
      return undefined;
    });

    await expect(runMigrations(createFakeDb(client))).rejects.toThrow('insert failed');

    expect(client.calls.map((c) => c.text)).not.toContain('COMMIT');
    expect(client.releases).toEqual([true]);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  test('a connection lost during a migration gives the caller that error, with no log of its own, and keeps its error listener', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) return { rows: [] };
      if (text.startsWith('INSERT INTO migrations')) throw lost;
      return undefined;
    });

    expect(await runMigrations(createFakeDb(client)).catch((err: unknown) => err)).toBe(lost);

    expect(errorSpy).not.toHaveBeenCalled();
    expect(client.releases).toEqual([true]);
    expect(client.errorListeners).toBe(1);
  });

  test('gives up on a database that no longer answers while it looks up which migrations are applied', async () => {
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    const client = createFakeClient(() => undefined);
    const answer = client.query.bind(client);
    client.query = (text, values) => text.startsWith('SELECT name FROM migrations') ? new Promise(() => undefined) : answer(text, values);

    try {
      const err = await runMigrations(createFakeDb(client)).catch((e: unknown) => e);
      expect(isDatabaseAway(err)).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
    }

    expect(client.releases).toEqual([true]);
  });

  test('logs a notice raised while a migration runs, then detaches the listener', async () => {
    let pendingChecks = 0;
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) {
        pendingChecks += 1;
        return pendingChecks === 1 ? { rows: [] } : { rows: [{ name: 'applied' }] };
      }
      if (text !== 'BEGIN' && !text.startsWith('INSERT') && text !== 'COMMIT' && !text.startsWith('SELECT') && !text.startsWith('CREATE TABLE IF NOT EXISTS migrations')) {
        for (const listener of client.listeners) listener({ message: '044: deleted 2 entity_metadata rows with a NULL value' });
      }
      return undefined;
    });

    await runMigrations(createFakeDb(client));

    expect(infoSpy).toHaveBeenCalledWith(`[Migrations] ${migrationFiles[0]}: 044: deleted 2 entity_metadata rows with a NULL value`);
    expect(client.listeners.size).toBe(0);
  });

  test('detaches the notice listener when the migration fails', async () => {
    const client = createFakeClient((text) => {
      if (text.startsWith('SELECT name FROM migrations')) return { rows: [] };
      if (text.startsWith('INSERT INTO migrations')) throw new Error('insert failed');
      return undefined;
    });

    await expect(runMigrations(createFakeDb(client))).rejects.toThrow('insert failed');

    expect(client.listeners.size).toBe(0);
  });
});
