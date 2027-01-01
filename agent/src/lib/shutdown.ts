/** An open stream or terminal never ends by itself, so the wait for answers that are still being sent has a limit. */
const ANSWER_DELIVERY_LIMIT_MS = 250;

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

interface StoppableServer {
  stop(): Promise<void>;
}

async function shutDown(server: StoppableServer | undefined): Promise<void> {
  // From here on the agent refuses new requests, because Docker could kill it in the middle of a new action.
  const answersSent = server?.stop();
  if (running.size > 0) {
    console.info('Stopping after the running action. Docker kills the agent if that takes longer than its stop timeout, 10 seconds by default.');
  }
  while (running.size > 0) await Promise.allSettled(running);
  await Promise.race([answersSent, Bun.sleep(ANSWER_DELIVERY_LIMIT_MS)]);
  console.info('Agent stopped');
  process.exit(0);
}

/**
 * The agent is process 1 of its container, and Linux ignores SIGTERM for process 1 unless it has a handler. Without
 * this one, Docker waits 10 seconds and then kills the agent.
 *
 * @param getServer - Read at the signal, because the agent can wait a minute for its key file before the server starts.
 */
export function exitOnShutdownSignals(getServer: () => StoppableServer | undefined): void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void shutDown(getServer());
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
