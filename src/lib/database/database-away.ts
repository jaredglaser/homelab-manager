import { NO_ANSWER_CODE } from '@/lib/database/query-time-limit';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

const NETWORK_CODES = new Set([
  NO_ANSWER_CODE, 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
]);

/** PostgreSQL's own refusals while it starts, stops or has no connection left. */
const REFUSED_BY_POSTGRES = /^(?:08|53300$|57P)/;

/** node-postgres gives these no code. */
const LOST_CONNECTION = /^(?:Connection terminated|timeout expired|timeout exceeded when trying to connect|Client has encountered a connection error)/;

/** True when the database could not be reached, false when it answered with an error. Only for errors of database calls, because an agent that is down fails with the same network codes. */
export function isDatabaseAway(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ('code' in err && typeof err.code === 'string') return NETWORK_CODES.has(err.code) || REFUSED_BY_POSTGRES.test(err.code);
  // eslint-disable-next-line local/no-error-message-matching -- Transport: a lost connection, for which node-postgres has no code.
  return LOST_CONNECTION.test(err.message);
}

/** Runs database work, so that the browser can tell a database that is away from any other failure. */
export async function tagDatabaseAway<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (!isDatabaseAway(err)) throw err;
    throw new TaggedServerError('database_away', 'The database does not answer.');
  }
}
