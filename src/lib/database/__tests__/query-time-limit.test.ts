import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import type { Pool, PoolClient } from 'pg';
import { NO_ANSWER_CODE, QUERY_TIME_LIMIT_MS, queryWithTimeLimit, timeLimitedPool } from '@/lib/database/query-time-limit';

function fakePool() {
  const release = mock<(destroy?: boolean) => void>();
  const client = Object.assign(new EventEmitter(), { release });
  return { client, release, pool: { connect: mock(() => Promise.resolve(client as unknown as PoolClient)) as never } };
}

describe('queryWithTimeLimit', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns the result and gives the connection back', async () => {
    const { pool, client, release } = fakePool();
    expect(await queryWithTimeLimit(pool, () => Promise.resolve('rows'))).toBe('rows');
    jest.advanceTimersByTime(QUERY_TIME_LIMIT_MS + 100);
    expect(release.mock.calls).toEqual([[]]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('closes the connection and rejects when there is no answer in time', async () => {
    const { pool, release } = fakePool();
    const query = Promise.withResolvers<string>();
    let markStarted = () => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    release.mockImplementation(() => { query.reject(new Error('Connection terminated')); });
    const result = queryWithTimeLimit(pool, () => {
      markStarted();
      return query.promise;
    });
    await started;
    jest.advanceTimersByTime(QUERY_TIME_LIMIT_MS + 100);
    expect(String(await result.catch((err: unknown) => err))).toContain('did not answer within 5 seconds');
    expect(release.mock.calls).toEqual([[true]]);
  });

  it('closes a connection whose query failed, and survives its error event', async () => {
    const { pool, client, release } = fakePool();
    const result = queryWithTimeLimit(pool, () => {
      client.emit('error', new Error('Connection terminated unexpectedly'));
      return Promise.reject(new Error('Connection terminated unexpectedly'));
    });
    expect(String(await result.catch((err: unknown) => err))).toContain('Connection terminated unexpectedly');
    expect(release.mock.calls).toEqual([[true]]);
  });
});

describe('timeLimitedPool', () => {
  function limited(answer: (sql: string) => Promise<unknown>) {
    const release = mock<(destroy?: boolean) => void>();
    const query = mock<(sql: string, values?: unknown[]) => Promise<unknown>>((sql) => answer(sql));
    const client = Object.assign(new EventEmitter(), { release, query });
    const pool = timeLimitedPool({ connect: () => Promise.resolve(client) } as unknown as Pool);
    return { pool, query, release };
  }

  it('ends a query on the server before the limit of the connection, and stores nothing after a failure', async () => {
    const { pool, query, release } = limited((sql) => Promise.resolve({ rows: [sql] }));
    expect((await pool.query('INSERT', ['a'])).rows).toEqual(['INSERT']);
    expect(query.mock.calls).toEqual([['BEGIN; SET LOCAL statement_timeout = 4500'], ['INSERT', ['a']], ['COMMIT']]);
    expect(release.mock.calls).toEqual([[]]);
  });

  it('gives the connection up after a query that fails, without a COMMIT', async () => {
    const { pool, query, release } = limited((sql) => (sql === 'INSERT' ? Promise.reject(new Error('value too long')) : Promise.resolve()));
    expect(String(await pool.query('INSERT').catch((err: unknown) => err))).toContain('value too long');
    expect(query).toHaveBeenCalledTimes(2);
    expect(release.mock.calls).toEqual([[true]]);
  });

  it('reports a query that the server ended for the time limit as no answer', async () => {
    const { pool } = limited((sql) => (sql === 'INSERT' ? Promise.reject(Object.assign(new Error('canceling statement'), { code: '57014' })) : Promise.resolve()));
    expect(await pool.query('INSERT').catch((err: unknown) => err)).toMatchObject({ code: NO_ANSWER_CODE });
  });
});
