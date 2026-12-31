import { databaseConnectionManager } from '@/lib/clients/database-client';

type Cleanup = () => void | Promise<void>;

const cleanups: Cleanup[] = [];

/** Adds work to do before the database connections close. */
export function onShutdown(cleanup: Cleanup): void {
  cleanups.push(cleanup);
}

async function shutDown(): Promise<void> {
  console.info('[Server] Shutdown signal received, cleaning up...');

  try {
    for (const cleanup of cleanups) await cleanup();
    await databaseConnectionManager.closeAll();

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
  process.on('SIGTERM', () => void shutDown());
  process.on('SIGINT', () => void shutDown());
}
