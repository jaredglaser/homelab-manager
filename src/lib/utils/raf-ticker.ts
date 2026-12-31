export type TickCallback = (now: number) => void;

/**
 * Steps per second of everything that moves with time. Without a graphics card, the browser redraws most of the page on
 * the CPU at each step, so a higher number costs more. The charts move a few pixels a second, so 20 steps look smooth.
 */
export const MOTION_STEPS_PER_SECOND = 20;

// The browser draws a frame every 17 ms at 60 Hz. Ending the timer 8 ms early makes the next frame the one that is due.
const STEP_TIMER_MS = 1000 / MOTION_STEPS_PER_SECOND - 8;

const subscribers = new Set<TickCallback>();

let frameId: number | null = null;
let timerId: ReturnType<typeof setTimeout> | null = null;

function stop(): void {
  if (frameId !== null) cancelAnimationFrame(frameId);
  if (timerId !== null) clearTimeout(timerId);
  frameId = null;
  timerId = null;
}

function requestStep(): void {
  timerId = null;
  frameId = requestAnimationFrame(runStep);
}

function runStep(now: number): void {
  frameId = null;
  // Must be set before the callbacks run. Otherwise a callback that subscribes would start a second loop.
  timerId = setTimeout(requestStep, STEP_TIMER_MS);
  for (const cb of subscribers) {
    try {
      cb(now);
    } catch (err) {
      console.error('raf-ticker: a subscriber threw and was removed.', err);
      subscribers.delete(cb);
    }
  }
  if (subscribers.size === 0) stop();
}

/**
 * One clock shared by everything that moves, so all of it changes in the same frames and the browser rests in between.
 */
export function subscribeRafTicker(cb: TickCallback): () => void {
  subscribers.add(cb);
  if (frameId === null && timerId === null) requestStep();
  return () => {
    subscribers.delete(cb);
    if (subscribers.size === 0) stop();
  };
}
