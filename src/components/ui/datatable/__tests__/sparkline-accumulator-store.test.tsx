import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  getSparklinePoints,
  ingestSparklineData,
  resetSparklineStore,
  subscribeSparkline,
} from '@/components/ui/datatable/sparkline-accumulator-store';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';

const NOW = 1_700_000_000_000;

function makePoints(offsets: number[], value = 50) {
  return offsets.map((offset) => ({ timestamp: NOW + offset, value }));
}

beforeEach(() => {
  resetSparklineStore();
});

describe('ingestSparklineData', () => {
  it('returns an empty array for an unknown key', () => {
    expect(getSparklinePoints('missing')).toEqual([]);
  });

  it('ignores empty data without creating a series', () => {
    ingestSparklineData('a', [], NOW);
    expect(getSparklinePoints('a')).toEqual([]);
  });

  it('waits (no points) while the latest point is too old to draw', () => {
    ingestSparklineData('a', makePoints([-30000]), NOW);
    expect(getSparklinePoints('a')).toEqual([]);
  });

  it('seeds from cached data several seconds old (return from another tab)', () => {
    // Points are seconds old but inside the canvas window, so the series seeds at
    // once rather than shimmer while the corrective refetch lands (tab-switch case).
    ingestSparklineData('a', makePoints([-20000, -15000, -10000]), NOW);
    expect(getSparklinePoints('a')).toHaveLength(3);
  });

  it('seeds the window once a fresh point arrives', () => {
    ingestSparklineData('a', makePoints([-1000, 0]), NOW);
    expect(getSparklinePoints('a')).toHaveLength(2);
  });

  it('transitions from waiting to seeded when drawable data follows undrawable data', () => {
    ingestSparklineData('a', makePoints([-30000]), NOW);
    expect(getSparklinePoints('a')).toEqual([]);

    ingestSparklineData('a', makePoints([-500, 0]), NOW);
    expect(getSparklinePoints('a')).toHaveLength(2);
  });

  it('appends only points newer than the last seen timestamp', () => {
    ingestSparklineData('a', makePoints([-1000, 0]), NOW);
    ingestSparklineData('a', makePoints([-1000, 0, 1000]), NOW);
    expect(getSparklinePoints('a')).toHaveLength(3);
  });

  it('fills in the history when it arrives after the first live point', () => {
    ingestSparklineData('a', makePoints([400], 7), NOW);
    ingestSparklineData('a', [...makePoints([-2000, -1000, 0]), ...makePoints([1400], 7)], NOW);

    // The point at 0 is the live point at 400 again, with its time rounded down to the second.
    expect(getSparklinePoints('a')).toEqual([...makePoints([-2000, -1000]), ...makePoints([400, 1400], 7)]);
  });

  it('is idempotent: replaying the same window keeps the same array reference', () => {
    const data = makePoints([-1000, 0]);
    ingestSparklineData('a', data, NOW);
    const first = getSparklinePoints('a');
    ingestSparklineData('a', data, NOW);
    expect(getSparklinePoints('a')).toBe(first);
  });

  it('drops points older than the 35s window when accumulating', () => {
    ingestSparklineData('a', makePoints([0]), NOW);
    const old = { timestamp: NOW - 36000, value: 1 };
    ingestSparklineData('a', [old, { timestamp: NOW, value: 2 }, { timestamp: NOW + 1000, value: 3 }], NOW);

    const points = getSparklinePoints('a');
    expect(points.every((p) => p.timestamp >= NOW + 1000 - 35000)).toBe(true);
    expect(points.some((p) => p.timestamp === old.timestamp)).toBe(false);
  });
});

describe('subscribeSparkline eviction', () => {
  let timers: TimerMock;

  beforeEach(() => {
    timers = mockSetTimeout({ fireImmediately: true });
  });

  afterEach(() => {
    timers.restore();
  });

  it('evicts the series once the last subscriber leaves', () => {
    ingestSparklineData('a', makePoints([0]), NOW);
    const unsubscribe = subscribeSparkline('a', () => {});
    expect(getSparklinePoints('a')).toHaveLength(1);

    unsubscribe();
    expect(getSparklinePoints('a')).toEqual([]);
  });

  it('keeps the series while another subscriber remains', () => {
    ingestSparklineData('a', makePoints([0]), NOW);
    const first = subscribeSparkline('a', () => {});
    const second = subscribeSparkline('a', () => {});

    first();
    expect(getSparklinePoints('a')).toHaveLength(1);

    second();
    expect(getSparklinePoints('a')).toEqual([]);
  });
});

describe('subscribeSparkline resume', () => {
  it('cancels a pending eviction when a subscriber returns before the grace window', () => {
    // setTimeout returns an id but never fires, modelling a still-pending eviction.
    const timers = mockSetTimeout();

    try {
      ingestSparklineData('a', makePoints([0]), NOW);
      const unsubscribe = subscribeSparkline('a', () => {});
      unsubscribe();

      // Resubscribing before the grace window must cancel the scheduled eviction.
      subscribeSparkline('a', () => {});

      expect(timers.clearSpy).toHaveBeenCalled();
      expect(getSparklinePoints('a')).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });
});
