/** Time for the last answer to reach the manager, because exiting drops what is not sent yet. */
const ANSWER_DELIVERY_MS = 250;

const running = new Set<Promise<unknown>>();

/** For work that loses something when the process ends in the middle, such as a deploy. */
export async function finishBeforeExit<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  try {
    return await work;
  } finally {
    running.delete(work);
  }
}

async function shutDown(): Promise<void> {
  if (running.size > 0) {
    console.info('Stopping after the running action. Docker kills the agent if that takes longer than its stop timeout, 10 seconds by default.');
  }
  do {
    await Promise.allSettled(running);
    await Bun.sleep(ANSWER_DELIVERY_MS);
  } while (running.size > 0);
  console.info('Agent stopped');
  process.exit(0);
}

/**
 * The agent is process 1 of its container, and Linux ignores SIGTERM for process 1 unless it has a handler. Without
 * this one, Docker waits 10 seconds and then kills the agent.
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
