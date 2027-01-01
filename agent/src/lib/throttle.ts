export interface Throttled {
  (): void;
  cancel(): void;
}

/** Calls `run` at once, then at most once per `everyMs`. A call in between makes one run at the end of that time. */
export function throttle(run: () => void, everyMs: number): Throttled {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  const runNow = () => {
    waiting = false;
    timer = setTimeout(() => {
      timer = undefined;
      if (waiting) runNow();
    }, everyMs);
    run();
  };
  const call = () => {
    if (timer === undefined) runNow();
    else waiting = true;
  };
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    waiting = false;
  };
  return Object.assign(call, { cancel });
}
