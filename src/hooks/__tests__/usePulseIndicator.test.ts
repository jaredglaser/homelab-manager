import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { installMotionClock } from '@/lib/test/motion-clock';
import { LATE_THRESHOLD_MS } from '@/lib/constants/ui-timing';

const { cleanup, renderHook, act } = await import('@testing-library/react');
const { usePulseIndicator } = await import('../usePulseIndicator');

const FIRST = 1700000002345;
const ACTIVE = 'var(--indicator-active)';
const LATE = 'var(--indicator-late)';

function renderIndicator(ts: number, isStale = false) {
  const indicator = document.createElement('div');
  const dot = document.createElement('div');
  const ping = document.createElement('div');
  const hook = renderHook((props: { ts: number }) => {
    const refs = usePulseIndicator(props.ts, isStale);
    refs.indicatorRef.current = indicator;
    refs.dotRef.current = dot;
    refs.pingRef.current = ping;
  }, { initialProps: { ts } });
  return { ...hook, indicator, dot, ping };
}

function advance(ms: number) {
  act(() => { jest.advanceTimersByTime(ms); });
}

describe('usePulseIndicator', () => {
  let clock: ReturnType<typeof installMotionClock>;
  beforeEach(() => { clock = installMotionClock(); });
  afterEach(() => {
    cleanup();
    clock.restore();
  });

  it('leaves the elements alone before the first update', () => {
    const { indicator, dot } = renderIndicator(0);
    advance(LATE_THRESHOLD_MS * 2);

    expect(indicator.title).toBe('');
    expect(dot.style.backgroundColor).toBe('');
  });

  it('marks a new update as active', () => {
    const { rerender, indicator, dot } = renderIndicator(0);
    rerender({ ts: FIRST });

    expect(dot.style.backgroundColor).toBe(ACTIVE);
    expect(indicator.title).toContain('Last updated:');
  });

  it('turns late when no update follows, and active again with the next one', () => {
    const { rerender, dot } = renderIndicator(0);
    rerender({ ts: FIRST });
    advance(LATE_THRESHOLD_MS + 100);
    expect(dot.style.backgroundColor).toBe(LATE);

    rerender({ ts: FIRST + 3000 });
    expect(dot.style.backgroundColor).toBe(ACTIVE);
  });

  it('turns late when no update follows the value it mounted with', () => {
    const { dot } = renderIndicator(FIRST);
    advance(LATE_THRESHOLD_MS + 100);

    expect(dot.style.backgroundColor).toBe(LATE);
  });

  it('stays active while updates keep coming', () => {
    const { rerender, dot } = renderIndicator(0);
    for (let i = 1; i <= 5; i++) {
      rerender({ ts: FIRST + i * 1000 });
      advance(LATE_THRESHOLD_MS / 2);
    }

    expect(dot.style.backgroundColor).toBe(ACTIVE);
  });

  it('does not count an earlier newest row from a history refresh as an update', () => {
    const { rerender, indicator, dot } = renderIndicator(FIRST);
    rerender({ ts: FIRST - 345 });

    expect(indicator.title).toBe('');
    expect(dot.style.backgroundColor).toBe('');
  });

  it('does not turn a stale container active when a refresh brings a newer row', () => {
    const { rerender, dot } = renderIndicator(FIRST, true);
    rerender({ ts: FIRST + 1000 });

    expect(dot.style.backgroundColor).toBe('');
  });

  it('does not touch the dot after unmount', () => {
    const { rerender, unmount, dot } = renderIndicator(0);
    rerender({ ts: FIRST });
    unmount();
    advance(LATE_THRESHOLD_MS + 100);

    expect(dot.style.backgroundColor).toBe(ACTIVE);
  });

  it('grows and fades a ping after each update', () => {
    const { rerender, ping } = renderIndicator(0);
    clock.step();
    expect(ping.style.opacity).toBe('');

    rerender({ ts: FIRST });
    clock.step(5);
    expect(Number(ping.style.opacity)).toBeLessThan(1);
    expect(Number(ping.style.opacity)).toBeGreaterThan(0);

    clock.step(20);
    expect(ping.style.opacity).toBe('0');
    expect(ping.style.transform).toBe('scale(2)');

    rerender({ ts: FIRST + 1000 });
    clock.step(2);
    expect(Number(ping.style.opacity)).toBeGreaterThan(0);
  });

  it('lets the clock rest once the ping has faded, until the next update', () => {
    const { rerender } = renderIndicator(0);
    rerender({ ts: FIRST });
    clock.step(20);
    const frames = clock.frames();
    clock.step(20);
    expect(clock.frames()).toBe(frames);

    rerender({ ts: FIRST + 1000 });
    clock.step(2);
    expect(clock.frames()).toBeGreaterThan(frames);
  });

  it('does not ping for a stale container', () => {
    const { rerender, ping } = renderIndicator(FIRST, true);
    rerender({ ts: FIRST + 1000 });
    clock.step(3);

    expect(ping.style.opacity).toBe('');
  });

  it('does not ping when the user asked for reduced motion', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia;
    try {
      const { rerender, ping } = renderIndicator(0);
      rerender({ ts: FIRST });
      clock.step(3);
      expect(ping.style.opacity).toBe('');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
