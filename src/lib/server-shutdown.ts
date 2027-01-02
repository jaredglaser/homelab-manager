import { databaseConnectionManager } from '@/lib/clients/database-client';
import { runningWorkDone } from '@/lib/running-work';

type Cleanup = () => void | Promise<void>;

// Docker kills a container that has not stopped after 10 seconds. Both limits together must stay well below that.
const RUNNING_WORK_LIMIT_MS = 5_000;
const CLEANUP_LIMIT_MS = 2_000;

const cleanups: Cleanup[] = [];

/** Adds work to do before the database connections close. */
export function onShutdown(cleanup: Cleanup): void {
  cleanups.push(cleanup);
}

async function endsWithin(limitMs: number, work: Promise<void>): Promise<boolean> {
  const expired = Promise.withResolvers<false>();
  const timer = setTimeout(() => expired.resolve(false), limitMs);
  try {
    return await Promise.race([work.then(() => true), expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups) await cleanup();
  await databaseConnectionManager.closeAll();
}

async function shutDown(): Promise<void> {
  console.info('[Server] Shutdown signal received, cleaning up...');

  try {
    if (!(await endsWithin(RUNNING_WORK_LIMIT_MS, runningWorkDone()))) {
      console.error(`[Server] A change to the stacks repository was still being saved after ${RUNNING_WORK_LIMIT_MS / 1000} seconds and is cut off`);
    }
    // Closing the database connections waits for running queries, and a database that hangs never answers them.
    if (!(await endsWithin(CLEANUP_LIMIT_MS, cleanUp()))) {
      throw new Error(`Not finished after ${CLEANUP_LIMIT_MS / 1000} seconds`);
    }

    console.info('[Server] Cleanup complete');
    process.exit(0);
  } catch (err) {
    console.error('[Server] Error during cleanup:', err);
    process.exit(1);
  }
}

/**
 * Must run when the process starts, before any request. A health check alone opens database connections, and pg keeps
 * an unused connection for 10 seconds. Without this handler they keep the process alive that long after SIGTERM, and
 * Docker kills a container that has not stopped after 10 seconds.
 */
export function exitOnShutdownSignals(): void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void shutDown();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
