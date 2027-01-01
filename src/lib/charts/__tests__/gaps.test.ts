import { describe, expect, it } from 'bun:test';
import { pointsWithGaps } from '@/lib/charts/gaps';

interface Row {
  time: number;
  value: number | null;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

/** Rows at the given multiples of `step`, each with the value 5. */
function rowsAt(step: number, indexes: number[]): Row[] {
  return indexes.map((i) => ({ time: START + i * step, value: 5 }));
}

const points = (rows: Row[]) => pointsWithGaps(rows, (row) => row.value);
const breaks = (rows: Row[]) => points(rows).filter(([, value]) => value === null);

describe('pointsWithGaps', () => {
  it.each([
    ['1 hour', MINUTE],
    ['1 day', 144 * SECOND],
    ['7 days', HOUR],
    ['30 days', 72 * MINUTE],
  ])('breaks the line only where points are missing in the %s range', (_range, step) => {
    const at = (i: number) => START + i * step;

    expect(breaks(rowsAt(step, [0, 1, 2, 3, 4, 5, 6]))).toEqual([]);
    expect(points(rowsAt(step, [0, 1, 5, 6]))).toEqual([
      [at(0), 5],
      [at(1), 5],
      [at(2), null],
      [at(3), null],
      [at(4), null],
      [at(5), 5],
      [at(6), 5],
    ]);
  });

  it('breaks the line where a metric was not measured while others were', () => {
    const rows = rowsAt(MINUTE, [0, 1, 2, 3, 4, 5, 6]).map((row, i) => (i >= 2 && i <= 4 ? { ...row, value: null } : row));
    expect(points(rows)).toEqual(points(rowsAt(MINUTE, [0, 1, 5, 6])));
  });

  it('keeps the line whole over the silence after a container was replaced', () => {
    expect(breaks(rowsAt(SECOND, [0, 1, 2, 80, 81]))).toEqual([]);
    expect(breaks(rowsAt(MINUTE, [0, 1, 3, 4]))).toEqual([]);
  });

  it('draws a lone measurement over its whole step', () => {
    expect(points(rowsAt(HOUR, [0, 1, 5]))).toEqual([
      [START, 5],
      [START + HOUR, 5],
      [START + 2 * HOUR, null],
      [START + 3 * HOUR, null],
      [START + 4 * HOUR, null],
      [START + 5 * HOUR, 5],
      [START + 6 * HOUR, 5],
    ]);
  });

  it('returns no points for a metric without any measurement', () => {
    expect(points([{ time: START, value: null }])).toEqual([]);
  });
});
