import { jest } from 'bun:test';
import { MOTION_STEPS_PER_SECOND } from '@/lib/utils/raf-ticker';

/**
 * Drives the shared motion clock by hand: fake timers plus captured animation frames. Call `restore` when the test ends,
 * after the component or hook under test is unmounted.
 */
export function installMotionClock(): { step: (count?: number) => void; frames: () => number; restore: () => void } {
  jest.useFakeTimers();
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  let nextId = 0;
  let requested = 0;
  const queue = new Map<number, FrameRequestCallback>();
  globalThis.requestAnimationFrame = (cb) => {
    requested += 1;
    nextId += 1;
    queue.set(nextId, cb);
    return nextId;
  };
  globalThis.cancelAnimationFrame = (id) => { queue.delete(id); };

  const step = (count = 1) => {
    for (let i = 0; i < count; i++) {
      if (queue.size === 0) jest.advanceTimersByTime(1000 / MOTION_STEPS_PER_SECOND);
      const due = [...queue.values()];
      queue.clear();
      for (const cb of due) cb(performance.now());
    }
  };
  return {
    step,
    frames: () => requested,
    restore: () => {
      globalThis.requestAnimationFrame = originalRequest;
      globalThis.cancelAnimationFrame = originalCancel;
      jest.useRealTimers();
    },
  };
}
