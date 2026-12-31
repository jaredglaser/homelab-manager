import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { installMotionClock } from '@/lib/test/motion-clock';
import { subscribeRafTicker } from '../raf-ticker';

describe('raf-ticker', () => {
  let clock: ReturnType<typeof installMotionClock>;
  const active: Array<() => void> = [];
  const subscribe = (cb: (now: number) => void) => {
    const unsubscribe = subscribeRafTicker(cb);
    active.push(unsubscribe);
    return unsubscribe;
  };

  beforeEach(() => { clock = installMotionClock(); });
  afterEach(() => {
    for (const unsubscribe of active.splice(0)) unsubscribe();
    clock.restore();
  });

  it('calls every subscriber in the same frame', () => {
    const a = mock((_now: number) => {});
    const b = mock((_now: number) => {});
    subscribe(a);
    subscribe(b);
    clock.step();

    expect(clock.frames()).toBe(1);
    expect(a.mock.calls).toEqual(b.mock.calls);
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('asks for no frame between steps', () => {
    const cb = mock(() => {});
    subscribe(cb);
    clock.step();
    expect(clock.frames()).toBe(1);

    jest.advanceTimersByTime(20);
    expect(clock.frames()).toBe(1);

    clock.step(20);
    expect(clock.frames()).toBe(21);
    expect(cb).toHaveBeenCalledTimes(21);
  });

  it('stops after the last unsubscribe and starts again for a new subscriber', () => {
    const first = mock(() => {});
    const unsubscribe = subscribe(first);
    clock.step();
    unsubscribe();
    clock.step(3);
    expect(first).toHaveBeenCalledTimes(1);
    expect(clock.frames()).toBe(1);

    const second = mock(() => {});
    subscribe(second);
    clock.step(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(clock.frames()).toBe(3);
  });

  it('keeps one loop when a subscriber leaves and another joins during a step', () => {
    const joined = mock(() => {});
    const unsubscribe = subscribe(() => {
      unsubscribe();
      subscribe(joined);
    });
    clock.step();
    joined.mockClear();
    clock.step(3);

    expect(joined).toHaveBeenCalledTimes(3);
    expect(clock.frames()).toBe(4);
  });

  it('removes a subscriber that throws and keeps the others moving', () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const thrower = mock(() => { throw new Error('boom'); });
      const other = mock(() => {});
      subscribe(thrower);
      subscribe(other);
      clock.step(3);

      expect(thrower).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(other).toHaveBeenCalledTimes(3);
    } finally {
      consoleError.mockRestore();
    }
  });
});
