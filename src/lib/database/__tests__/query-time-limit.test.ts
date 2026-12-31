import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import type { PoolClient } from 'pg';
import { QUERY_TIME_LIMIT_MS, queryWithTimeLimit } from '@/lib/database/query-time-limit';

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
