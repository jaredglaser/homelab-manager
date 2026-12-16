import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';

const { renderHook } = await import('@testing-library/react');
const { useVisibleRAF } = await import('../useVisibleRAF');

describe('useVisibleRAF', () => {
  let rafCallbacks: ((time: number) => void)[];
  let rafIdCounter: number;
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;
  let originalIO: typeof IntersectionObserver | undefined;

  // Captured IntersectionObserver instances so the test can drive visibility changes
  let ioInstances: Array<{
    cb: IntersectionObserverCallback;
    observed: Element[];
    disconnect: ReturnType<typeof mock>;
    // Helper to emit an intersection event
    emit: (target: Element, isIntersecting: boolean) => void;
  }>;

  beforeEach(() => {
    rafCallbacks = [];
    rafIdCounter = 0;
    originalRaf = globalThis.requestAnimationFrame;
    originalCancelRaf = globalThis.cancelAnimationFrame;

    globalThis.requestAnimationFrame = mock((cb: FrameRequestCallback) => {
      const id = ++rafIdCounter;
      rafCallbacks.push(cb as (time: number) => void);
      return id;
    }) as unknown as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = mock(() => {}) as unknown as typeof cancelAnimationFrame;

    ioInstances = [];
    originalIO = globalThis.IntersectionObserver;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const MockIO: any = class {
      cb: IntersectionObserverCallback;
      observed: Element[] = [];
      disconnect = mock(() => {});
      root = null;
      rootMargin = '';
      thresholds: readonly number[] = [];

      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
        const self = this;
        ioInstances.push({
          cb: this.cb,
          observed: this.observed,
          disconnect: this.disconnect,
          emit: (target: Element, isIntersecting: boolean) => {
            self.cb(
              [{ isIntersecting, target } as unknown as IntersectionObserverEntry],
              self as unknown as IntersectionObserver,
            );
          },
        });
      }
      observe(el: Element) {
        this.observed.push(el);
      }
      unobserve() {}
      takeRecords() { return []; }
    };
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
    if (originalIO) globalThis.IntersectionObserver = originalIO;
  });

  function makeTargetRef() {
    return { current: document.createElement('div') };
  }

  it('accepts only callbacks that return a boolean or nothing', () => {
    // @ts-expect-error An async callback never holds full rate, and its rejection escapes the hook's catch.
    const asyncTick: Parameters<typeof useVisibleRAF>[1] = async () => true;
    // @ts-expect-error A number is not a tick result.
    const numberTick: Parameters<typeof useVisibleRAF>[1] = (now: number) => now + 1;
    expect([asyncTick, numberTick]).toHaveLength(2);
  });

  it('runs rAF when IntersectionObserver reports isIntersecting: true', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    expect(ioInstances.length).toBe(1);
    expect(rafCallbacks.length).toBe(0);

    // Fire "visible"
    ioInstances[0].emit(targetRef.current, true);

    expect(rafCallbacks.length).toBe(1);

    // Invoke the frame callback; user callback should be called
    rafCallbacks[0](performance.now());
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('cancels rAF when IntersectionObserver reports isIntersecting: false', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    const ioInstance = ioInstances[0];

    // Visible → rAF queued
    ioInstance.emit(targetRef.current, true);
    expect(rafCallbacks.length).toBe(1);

    const cafSpy = globalThis.cancelAnimationFrame as unknown as ReturnType<typeof mock>;
    const callsBefore = cafSpy.mock.calls.length;

    // Invisible → cancel
    ioInstance.emit(targetRef.current, false);
    expect(cafSpy.mock.calls.length).toBeGreaterThan(callsBefore);
  });

  it('resumes rAF when transitioning false → true', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    const ioInstance = ioInstances[0];

    ioInstance.emit(targetRef.current, true);
    ioInstance.emit(targetRef.current, false);

    const rafCountBefore = rafCallbacks.length;

    ioInstance.emit(targetRef.current, true);
    expect(rafCallbacks.length).toBeGreaterThan(rafCountBefore);
  });

  it('re-scheduling itself continues the loop while visible', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    ioInstances[0].emit(targetRef.current, true);

    // Drive 3 frames. Timestamps advance past the shared ticker's idle gate
    // (an idle subscriber only gets ticks ~100ms apart).
    let ts = performance.now();
    for (let i = 0; i < 3; i++) {
      const frame = rafCallbacks.shift();
      ts += 200;
      if (frame) frame(ts);
    }

    expect(cb).toHaveBeenCalledTimes(3);
  });

  it('disconnects observer and cancels rAF on unmount', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    const { unmount } = renderHook(() => useVisibleRAF(targetRef, cb));

    // Make it visible so there is a pending rAF to cancel
    ioInstances[0].emit(targetRef.current, true);

    const cafSpy = globalThis.cancelAnimationFrame as unknown as ReturnType<typeof mock>;
    const cafBefore = cafSpy.mock.calls.length;

    unmount();

    expect(ioInstances[0].disconnect).toHaveBeenCalled();
    expect(cafSpy.mock.calls.length).toBeGreaterThan(cafBefore);
  });

  it('uses latest callback without re-subscribing (stale-closure free)', () => {
    const cb1 = mock(() => undefined);
    const cb2 = mock(() => undefined);
    const targetRef = makeTargetRef();

    const { rerender } = renderHook(
      ({ fn }: { fn: (ts: number) => boolean | undefined }) => useVisibleRAF(targetRef, fn),
      { initialProps: { fn: cb1 } },
    );

    ioInstances[0].emit(targetRef.current, true);

    // Rerender with a new callback; should NOT create a new observer
    rerender({ fn: cb2 });

    expect(ioInstances.length).toBe(1);

    // Fire a frame; cb2 should be invoked, not cb1
    rafCallbacks[0](performance.now());
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb1).not.toHaveBeenCalled();
  });

  it('warns and no-ops (no observer) when targetRef.current is null', () => {
    const cb = mock(() => undefined);
    const targetRef = { current: null };

    const warnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = warnSpy as unknown as typeof console.warn;

    try {
      renderHook(() => useVisibleRAF(targetRef, cb));

      expect(ioInstances.length).toBe(0);
      expect(rafCallbacks.length).toBe(0);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      console.warn = originalWarn;
    }
  });

  it('starts the loop when a batched dispatch ends in isIntersecting:true', () => {
    // Regression: a batched first dispatch carries a stale "false" then the
    // corrective "true"; the loop must key off the last entry, not the first.
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    const ioInstance = ioInstances[0];
    ioInstance.cb(
      [
        { isIntersecting: false, target: targetRef.current },
        { isIntersecting: true, target: targetRef.current },
      ] as unknown as IntersectionObserverEntry[],
      ioInstance as unknown as IntersectionObserver,
    );

    expect(rafCallbacks.length).toBe(1);
    rafCallbacks[0](performance.now());
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('stays stopped when a batched dispatch ends in isIntersecting:false', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    const ioInstance = ioInstances[0];
    ioInstance.cb(
      [
        { isIntersecting: true, target: targetRef.current },
        { isIntersecting: false, target: targetRef.current },
      ] as unknown as IntersectionObserverEntry[],
      ioInstance as unknown as IntersectionObserver,
    );

    // The trailing "false" wins: only the latest entry is acted on, so no
    // rAF loop starts and the callback never runs.
    expect(rafCallbacks.length).toBe(0);
    expect(cb).not.toHaveBeenCalled();
  });

  it('does not double-schedule rAF on repeated isIntersecting:true emits', () => {
    const cb = mock(() => undefined);
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb));

    const ioInstance = ioInstances[0];
    const rafSpy = globalThis.requestAnimationFrame as unknown as ReturnType<typeof mock>;
    const rafCallsBefore = rafSpy.mock.calls.length;

    ioInstance.emit(targetRef.current, true);
    ioInstance.emit(targetRef.current, true);
    ioInstance.emit(targetRef.current, true);

    // Without the `visible` guard, three emits would queue three parallel rAF loops.
    // Assert on the mock's call count directly so this cannot be masked by
    // coincidental buffer-length matches in future refactors.
    expect(rafSpy.mock.calls.length - rafCallsBefore).toBe(1);
  });

  it('disconnects old observer and observes new element when targetRef identity changes', () => {
    const cb = mock(() => undefined);
    const targetRef1 = makeTargetRef();
    const targetRef2 = makeTargetRef();

    const { rerender } = renderHook(
      ({ ref }: { ref: { current: Element | null } }) => useVisibleRAF(ref, cb),
      { initialProps: { ref: targetRef1 } },
    );

    expect(ioInstances.length).toBe(1);
    const firstObserver = ioInstances[0];

    rerender({ ref: targetRef2 });

    expect(firstObserver.disconnect).toHaveBeenCalled();
    expect(ioInstances.length).toBe(2);
    expect(ioInstances[1].observed).toContain(targetRef2.current);
  });

  it('falls back to unconditional rAF when IntersectionObserver is unavailable', () => {
    const originalIoInner = globalThis.IntersectionObserver;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).IntersectionObserver = undefined;

    try {
      const cb = mock(() => undefined);
      const targetRef = makeTargetRef();

      renderHook(() => useVisibleRAF(targetRef, cb));

      // rAF scheduled immediately without any IO events
      expect(rafCallbacks.length).toBe(1);

      rafCallbacks[0](performance.now());
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.IntersectionObserver = originalIoInner;
    }
  });

  it('cancels rAF on unmount in the IO-absent fallback path', () => {
    const originalIoInner = globalThis.IntersectionObserver;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).IntersectionObserver = undefined;

    try {
      const cb = mock(() => undefined);
      const targetRef = makeTargetRef();

      const { unmount } = renderHook(() => useVisibleRAF(targetRef, cb));

      const cafSpy = globalThis.cancelAnimationFrame as unknown as ReturnType<typeof mock>;
      const cafBefore = cafSpy.mock.calls.length;

      unmount();

      expect(cafSpy.mock.calls.length).toBeGreaterThan(cafBefore);
    } finally {
      globalThis.IntersectionObserver = originalIoInner;
    }
  });

  it('falls back to unconditional rAF when IntersectionObserver constructor throws', () => {
    const originalIoInner = globalThis.IntersectionObserver;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).IntersectionObserver = function ThrowingObserver() {
      throw new Error('options bag rejected');
    };

    const errSpy = mock(() => {});
    const originalErr = console.error;
    console.error = errSpy as unknown as typeof console.error;

    try {
      const cb = mock(() => undefined);
      const targetRef = makeTargetRef();

      renderHook(() => useVisibleRAF(targetRef, cb));

      expect(rafCallbacks.length).toBe(1);
      expect(errSpy).toHaveBeenCalled();

      rafCallbacks[0](performance.now());
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.IntersectionObserver = originalIoInner;
      console.error = originalErr;
    }
  });

  it('falls back to unconditional rAF when observer.observe() throws', () => {
    const originalIoInner = globalThis.IntersectionObserver;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).IntersectionObserver = class {
      observe() { throw new Error('detached node'); }
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
      root = null;
      rootMargin = '';
      thresholds: readonly number[] = [];
    };

    const errSpy = mock(() => {});
    const originalErr = console.error;
    console.error = errSpy as unknown as typeof console.error;

    try {
      const cb = mock(() => undefined);
      const targetRef = makeTargetRef();

      renderHook(() => useVisibleRAF(targetRef, cb));

      expect(rafCallbacks.length).toBe(1);
      expect(errSpy).toHaveBeenCalled();

      rafCallbacks[0](performance.now());
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.IntersectionObserver = originalIoInner;
      console.error = originalErr;
    }
  });

  it('fires onActiveChange on visibility transitions', () => {
    const cb = mock(() => undefined);
    const onActive = mock((_a: boolean) => {});
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb, onActive));

    ioInstances[0].emit(targetRef.current, true);
    expect(onActive).toHaveBeenCalledWith(true);

    rafCallbacks[0](performance.now());
    expect(cb).toHaveBeenCalledTimes(1);

    ioInstances[0].emit(targetRef.current, false);
    expect(onActive).toHaveBeenCalledWith(false);
  });

  it('notification-only mode subscribes nothing and still reports visibility', () => {
    const onActive = mock((_a: boolean) => {});
    const targetRef = makeTargetRef();
    const rafSpy = globalThis.requestAnimationFrame as unknown as ReturnType<typeof mock>;
    const rafCallsBefore = rafSpy.mock.calls.length;

    renderHook(() => useVisibleRAF(targetRef, undefined, onActive));

    ioInstances[0].emit(targetRef.current, true);
    expect(onActive).toHaveBeenCalledWith(true);
    expect(rafSpy.mock.calls.length).toBe(rafCallsBefore);

    ioInstances[0].emit(targetRef.current, false);
    expect(onActive).toHaveBeenCalledWith(false);
  });

  it('suppresses duplicate same-state onActiveChange dispatches', () => {
    const cb = mock(() => undefined);
    const onActive = mock((_a: boolean) => {});
    const targetRef = makeTargetRef();

    renderHook(() => useVisibleRAF(targetRef, cb, onActive));

    ioInstances[0].emit(targetRef.current, true);
    ioInstances[0].emit(targetRef.current, true);
    ioInstances[0].emit(targetRef.current, false);

    expect(onActive.mock.calls.map((call) => call[0])).toEqual([true, false]);
  });

  it('notification-only mode in the IO-absent fallback never fires onActiveChange', () => {
    const originalIoInner = globalThis.IntersectionObserver;
    (globalThis as unknown as Record<string, unknown>).IntersectionObserver = undefined;
    try {
      const onActive = mock((_a: boolean) => {});
      const targetRef = makeTargetRef();
      const rafSpy = globalThis.requestAnimationFrame as unknown as ReturnType<typeof mock>;
      const rafCallsBefore = rafSpy.mock.calls.length;

      renderHook(() => useVisibleRAF(targetRef, undefined, onActive));

      expect(onActive).not.toHaveBeenCalled();
      expect(rafSpy.mock.calls.length).toBe(rafCallsBefore);
    } finally {
      globalThis.IntersectionObserver = originalIoInner;
    }
  });

  it('stops the loop and logs when the callback throws, allowing resume on next visibility toggle', () => {
    const error = new Error('boom');
    let throwOnce = true;
    const cb = mock((_ts: number): undefined => {
      if (throwOnce) {
        throwOnce = false;
        throw error;
      }
    });
    const targetRef = makeTargetRef();

    const errSpy = mock(() => {});
    const originalErr = console.error;
    console.error = errSpy as unknown as typeof console.error;

    try {
      renderHook(() => useVisibleRAF(targetRef, cb));

      const ioInstance = ioInstances[0];
      const rafSpy = globalThis.requestAnimationFrame as unknown as ReturnType<typeof mock>;
      const cafSpy = globalThis.cancelAnimationFrame as unknown as ReturnType<typeof mock>;

      ioInstance.emit(targetRef.current, true);
      expect(rafCallbacks.length).toBe(1);

      const rafCallsBeforeFrame = rafSpy.mock.calls.length;
      const cafCallsBeforeFrame = cafSpy.mock.calls.length;

      // Fire the frame: callback throws, loop should tear down without propagating.
      expect(() => rafCallbacks[0](performance.now())).not.toThrow();

      expect(errSpy).toHaveBeenCalled();
      expect(rafSpy.mock.calls.length).toBe(rafCallsBeforeFrame); // no re-schedule
      expect(cafSpy.mock.calls.length).toBeGreaterThan(cafCallsBeforeFrame); // loop torn down

      // Next visibility toggle false → true restarts the loop (self-heals).
      ioInstance.emit(targetRef.current, false);
      const rafCallsAfterStop = rafSpy.mock.calls.length;
      ioInstance.emit(targetRef.current, true);
      expect(rafSpy.mock.calls.length).toBeGreaterThan(rafCallsAfterStop);
    } finally {
      console.error = originalErr;
    }
  });
});
