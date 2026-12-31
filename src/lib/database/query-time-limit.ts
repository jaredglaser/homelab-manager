import type { Pool, PoolClient } from 'pg';

export const QUERY_TIME_LIMIT_MS = 5_000;

export const NO_ANSWER_CODE = 'DATABASE_NO_ANSWER';

const noAnswer = (cause?: unknown) =>
  Object.assign(new Error(`The database did not answer within ${QUERY_TIME_LIMIT_MS / 1000} seconds`, { cause }), { code: NO_ANSWER_CODE });

/** Rejects after the time limit. The connection stays open, so the caller must close it. */
export async function withTimeLimit<T>(answer: Promise<T>): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(noAnswer()), QUERY_TIME_LIMIT_MS);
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
): Promise<T> {
  const client = await pool.connect();
  // A lost connection fires an 'error' event, and one that nobody listens to would end the process. It needs no handling here, because the query rejects too.
  const ignoreError = () => undefined;
  client.on('error', ignoreError);
  const timeout = new AbortController();
  const timer = setTimeout(() => {
    timeout.abort();
    client.release(true);
  }, QUERY_TIME_LIMIT_MS);
  try {
    const result = await run(client);
    if (!timeout.signal.aborted) {
      client.off('error', ignoreError);
      client.release();
    }
    return result;
  } catch (err) {
    if (timeout.signal.aborted) throw noAnswer(err);
    client.release(true);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
