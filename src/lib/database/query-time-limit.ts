import type { Pool, PoolClient, QueryResult } from 'pg';

export const QUERY_TIME_LIMIT_MS = 5_000;

export const NO_ANSWER_CODE = 'DATABASE_NO_ANSWER';

/** How much sooner the server gives up, so that its answer arrives before the connection is closed. */
const SERVER_MARGIN_MS = 500;

/** PostgreSQL's code for a query that ran over statement_timeout. */
const QUERY_CANCELED = '57014';

const noAnswer = (limitMs: number, cause?: unknown) =>
  Object.assign(new Error(`The database did not answer within ${limitMs / 1000} seconds`, { cause }), { code: NO_ANSWER_CODE });

/** Rejects after the time limit. The connection stays open, so the caller must close it. */
export async function withTimeLimit<T>(answer: Promise<T>): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(noAnswer(QUERY_TIME_LIMIT_MS)), QUERY_TIME_LIMIT_MS);
  try {
    return await Promise.race([answer, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * For queries that must fail instead of hang. When the database machine or the network is gone, a query on an open
 * connection can wait for many minutes and keeps one connection of the pool busy. After the time limit, this closes
 * the connection and rejects.
 */
export async function queryWithTimeLimit<T>(
  pool: Pick<Pool, 'connect'>,
  run: (client: PoolClient) => Promise<T>,
  limitMs = QUERY_TIME_LIMIT_MS,
): Promise<T> {
  const client = await pool.connect();
  // A lost connection fires an 'error' event, and one that nobody listens to would end the process. It needs no handling here, because the query rejects too.
  const ignoreError = () => undefined;
  client.on('error', ignoreError);
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort();
    client.release(true);
  }, limitMs);
  try {
    const result = await run(client);
    if (!timeout.signal.aborted) {
      client.off('error', ignoreError);
      client.release();
    }
    return result;
  } catch (err) {
    if (timeout.signal.aborted) throw noAnswer(limitMs, err);
    client.release(true);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The same pool, with a time limit for each `query`. Closing the connection does not end a query that waits for a lock:
 * PostgreSQL keeps it, and its connection, until the lock is gone. So the server gets a limit too. The transaction makes
 * sure that a write reported as failed is not stored later, which would store it twice after a retry.
 */
export function timeLimitedPool(pool: Pool, limitMs = QUERY_TIME_LIMIT_MS): Pool {
  const query = (text: string, values?: unknown[]): Promise<QueryResult> => queryWithTimeLimit(pool, async (client) => {
    try {
      await client.query(`BEGIN; SET LOCAL statement_timeout = ${limitMs - SERVER_MARGIN_MS}`);
      const result = await client.query(text, values);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === QUERY_CANCELED) throw noAnswer(limitMs, err);
      throw err;
    }
  }, limitMs);
  return new Proxy(pool, {
    get: (target, property): unknown => property === 'query' ? query : Reflect.get(target, property, target),
  });
}
