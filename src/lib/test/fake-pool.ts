import type { Pool } from 'pg';

/** A pool for code that must use `timeLimitedPool`: only its connections answer, so a query without a time limit fails. */
export function fakePool(query: (sql: string, values?: unknown[]) => Promise<unknown>): Pool {
  const client = { query, on: () => undefined, off: () => undefined, release: () => undefined };
  const unlimited = () => Promise.reject(new Error('This query has no time limit, use timeLimitedPool'));
  return { query: unlimited, connect: () => Promise.resolve(client) } as unknown as Pool;
}
