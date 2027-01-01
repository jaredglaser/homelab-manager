import { isDatabaseAway } from '@/lib/database/database-away';
import { retry } from '@/lib/utils/backoff';

/**
 * Runs a step of the worker's start, and runs it again for as long as the database cannot be reached. Ending the
 * process instead would leave the retry to Docker, which waits up to a minute before it starts a container again.
 * Any other error is thrown at once.
 */
export async function untilDatabaseAnswers<T>(step: () => Promise<T>): Promise<T> {
  let failures = 0;
  const result = await retry(step, {
    maxAttempts: Infinity,
    isRetryable: isDatabaseAway,
    baseMs: 1_000,
    capMs: 5_000,
    onRetry: (err, _attempt, delayMs) => {
      failures++;
      console.error(`[Worker] The database does not answer, trying again in ${delayMs / 1000} s: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  if (failures > 0) console.info('[Worker] The database answers, going on with the start');
  return result;
}
