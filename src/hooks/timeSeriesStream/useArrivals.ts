import { useCallback, useEffect, useRef, useState } from 'react';
import type { RowAccessors } from './types';

export const STALE_THRESHOLD_MS = 30_000;

interface Arrival {
  rowTime: number;
  arrivedAt: number;
}

interface UseArrivalsResult<TRow> {
  /** Entities with no new row for `STALE_THRESHOLD_MS`. Keeps its reference until the membership changes. */
  staleEntities: ReadonlySet<string>;
  /** True when no entity had a new row for `STALE_THRESHOLD_MS`. Without any row, the time since `expectsRows` turned true counts. */
  isStale: boolean;
  recordLive: (rows: TRow[]) => void;
  recordHistory: (rows: TRow[]) => void;
  markStale: () => void;
  /** Call once new rows are on screen: clearing when they arrive would show the old values as current until the next flush. */
  clearStale: () => void;
}

const isOld = (arrivedAt: number) => Date.now() - arrivedAt > STALE_THRESHOLD_MS;

const NONE: ReadonlySet<string> = new Set();

/**
 * Tracks when each entity last got a row newer than the ones it had, on the browser's clock,
 * so re-reading old history never counts as an arrival.
 */
export function useArrivals<TRow>(accessorsRef: React.RefObject<RowAccessors<TRow>>, expectsRows: boolean): UseArrivalsResult<TRow> {
  const arrivalsRef = useRef<Map<string, Arrival>>(new Map());
  const lastArrivalRef = useRef(0);
  const expectedSinceRef = useRef(Infinity);
  const [staleEntities, setStaleEntities] = useState<ReadonlySet<string>>(NONE);
  const [isStale, setIsStale] = useState(false);

  useEffect(() => {
    if (!expectsRows) return;
    expectedSinceRef.current = Date.now();
    return () => {
      // The next host must not be measured against the last row of one that was removed.
      expectedSinceRef.current = Infinity;
      lastArrivalRef.current = 0;
      setIsStale(false);
    };
  }, [expectsRows]);

  const record = useCallback((rows: TRow[], arrivedAtOf: (rowTime: number) => number) => {
    const { entity, time } = accessorsRef.current;
    const arrivals = arrivalsRef.current;

    for (const row of rows) {
      const id = entity(row);
      const rowTime = time(row);
      const known = arrivals.get(id);
      if (known && rowTime <= known.rowTime) continue;
      const arrivedAt = Math.max(known?.arrivedAt ?? 0, arrivedAtOf(rowTime));
      arrivals.set(id, { rowTime, arrivedAt });
      lastArrivalRef.current = Math.max(lastArrivalRef.current, arrivedAt);
    }
  }, [accessorsRef]);

  const recordLive = useCallback((rows: TRow[]) => {
    const now = Date.now();
    record(rows, () => now);
  }, [record]);

  // History can be old when it is read, so its own time decides. A long window or a browser clock that
  // runs ahead makes it look old for a reporting entity too, so only a live row keeps that one from markStale.
  const recordHistory = useCallback((rows: TRow[]) => {
    const now = Date.now();
    record(rows, (rowTime) => Math.min(now, rowTime));
  }, [record]);

  const markStale = useCallback(() => {
    if (isOld(lastArrivalRef.current || expectedSinceRef.current)) setIsStale(true);
    const old = [...arrivalsRef.current].filter(([, { arrivedAt }]) => isOld(arrivedAt)).map(([id]) => id);
    setStaleEntities((prev) => (old.every((id) => prev.has(id)) ? prev : new Set([...prev, ...old])));
  }, []);

  const clearStale = useCallback(() => {
    if (!isOld(lastArrivalRef.current)) setIsStale(false);
    setStaleEntities((prev) => {
      const next = new Set([...prev].filter((id) => isOld(arrivalsRef.current.get(id)?.arrivedAt ?? 0)));
      return next.size === prev.size ? prev : next;
    });
  }, []);

  return { staleEntities, isStale, recordLive, recordHistory, markStale, clearStale };
}
