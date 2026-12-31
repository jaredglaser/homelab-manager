import type { Pool } from 'pg';

/** A pool whose connections answer with `query` too, for code that gives its queries a time limit. */
export function fakePool(query: (sql: string, values?: unknown[]) => Promise<unknown>): Pool {
  const client = { query, on: () => undefined, off: () => undefined, release: () => undefined };
  return { query, connect: () => Promise.resolve(client) } as unknown as Pool;
}
