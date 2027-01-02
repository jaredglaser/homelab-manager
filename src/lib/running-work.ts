declare global {
  // Global, because the build puts this module into two bundles of the web server. The stacks repository adds work in
  // one, and the shutdown waits for it in the other.
  var runningWork: Set<Promise<unknown>> | undefined;
}

const running = (globalThis.runningWork ??= new Set());

/** For work that loses something when the process ends in the middle, such as a commit to the stacks repository. */
export async function finishBeforeExit<T>(work: Promise<T>): Promise<T> {
  running.add(work);
  try {
    return await work;
  } finally {
    running.delete(work);
  }
}

/** Work can start more work, so this waits until nothing is left. */
export async function runningWorkDone(): Promise<void> {
  while (running.size > 0) await Promise.allSettled(running);
}
