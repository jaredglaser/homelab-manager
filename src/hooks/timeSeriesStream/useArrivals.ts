import { useCallback, useRef, useState } from 'react';
import type { RowAccessors } from './types';

export const STALE_THRESHOLD_MS = 30_000;

interface Arrival {
  rowTime: number;
  arrivedAt: number;
}

interface UseArrivalsResult<TRow> {
  /** Entities with no new row for `STALE_THRESHOLD_MS`. Keeps its reference until the membership changes. */
  staleEntities: ReadonlySet<string>;
  /** True when no entity had a new row for `STALE_THRESHOLD_MS`. */
  isStale: boolean;
  recordLive: (rows: TRow[]) => void;
  /** For rows that replace the buffer: also forgets each entity whose rows the replacement drops. */
  recordHistory: (rows: TRow[]) => void;
  checkStale: () => void;
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Tracks when each entity last got a row newer than the ones it had, on the browser's clock,
 * so re-reading old history never counts as an arrival.
 */
export function useArrivals<TRow>(accessorsRef: React.RefObject<RowAccessors<TRow>>): UseArrivalsResult<TRow> {
  const arrivalsRef = useRef<Map<string, Arrival>>(new Map());
  const lastArrivalRef = useRef<number | null>(null);
  const [staleEntities, setStaleEntities] = useState<ReadonlySet<string>>(NONE);
  const [isStale, setIsStale] = useState(false);

  const record = useCallback((rows: TRow[], arrivedAtOf: (rowTime: number) => number) => {
    const { entity, time } = accessorsRef.current;
    const arrivals = arrivalsRef.current;
    const now = Date.now();
    const arrived = new Set<string>();

    for (const row of rows) {
      const id = entity(row);
      const rowTime = time(row);
      const known = arrivals.get(id);
      if (known && rowTime <= known.rowTime) continue;
      const arrivedAt = Math.max(known?.arrivedAt ?? 0, arrivedAtOf(rowTime));
      arrivals.set(id, { rowTime, arrivedAt });
      lastArrivalRef.current = Math.max(lastArrivalRef.current ?? 0, arrivedAt);
      if (now - arrivedAt <= STALE_THRESHOLD_MS) arrived.add(id);
    }

    if (arrived.size === 0) return;
    setIsStale(false);
    setStaleEntities((prev) => {
      const next = new Set([...prev].filter((id) => !arrived.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [accessorsRef]);

  const recordLive = useCallback((rows: TRow[]) => {
    const now = Date.now();
    record(rows, () => now);
  }, [record]);

  // History can be old when it is read, so its own time decides. A browser clock that runs ahead
  // makes it look too old only until the first live row, which comes before the next checkStale.
  const recordHistory = useCallback((rows: TRow[]) => {
    const now = Date.now();
    record(rows, (rowTime) => Math.min(now, rowTime));

    const { entity, time } = accessorsRef.current;
    const kept = new Set(rows.map(entity));
    const newest = rows.reduce((max, row) => Math.max(max, time(row)), 0);
    for (const [id, { rowTime }] of arrivalsRef.current) {
      if (!kept.has(id) && rowTime <= newest) arrivalsRef.current.delete(id);
    }
  }, [record, accessorsRef]);

  const checkStale = useCallback(() => {
    const now = Date.now();
    const last = lastArrivalRef.current;
    setIsStale(last !== null && now - last > STALE_THRESHOLD_MS);

    const next = new Set<string>();
    for (const [id, { arrivedAt }] of arrivalsRef.current) {
      if (now - arrivedAt > STALE_THRESHOLD_MS) next.add(id);
    }
    setStaleEntities((prev) => (next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next));
  }, []);

  return { staleEntities, isStale, recordLive, recordHistory, checkStale };
}
