import { SPARKLINE_TIME_WINDOW_MS } from '@/components/ui/datatable/SparklineCanvas';

export interface SparklinePoint {
  timestamp: number;
  value: number;
}

const SPARKLINE_WINDOW_MS = 35000;
// Seed once data overlaps the canvas window. The 5s margin keeps a visible
// segment (not a sliver at the left edge) and clears the pipeline's ~1-2.5s
// end-to-end data age (worker insert + poll tick + flush) so the first window seeds.
const MAX_SEED_AGE_MS = SPARKLINE_TIME_WINDOW_MS - 5_000;
// History times are rounded down to the second, so a history point less than a second before the first live point is that same point.
const HISTORY_STEP_MS = 1000;

// Keep an accumulator briefly after its last subscriber leaves so the
// unmount/remount the virtualizer triggers when repositioning rows resumes
// instead of reseeding (AGENTS.md#virtualizer-remount-state).
const EVICTION_GRACE_MS = 30000;

const EMPTY: SparklinePoint[] = [];

// A series exists only as 'waiting' or 'seeded'. The "nothing ingested yet" state
// is represented by the absence of a map entry, so it needs no phase literal.
type Phase = 'waiting' | 'seeded';

interface Series {
  points: SparklinePoint[];
  maxTs: number;
  phase: Phase;
}

const seriesByKey = new Map<string, Series>();
const subscribersByKey = new Map<string, Set<() => void>>();
const evictionTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function getSparklinePoints(key: string): SparklinePoint[] {
  return seriesByKey.get(key)?.points ?? EMPTY;
}

/**
 * Fold a fresh `data` window into the accumulator for `key`.
 *
 * Idempotent (replaying the same `data` keeps the same points array), so it is
 * safe to call during render. A series waits and shows a placeholder only while
 * its latest point is too old to draw inside the canvas window (older than
 * MAX_SEED_AGE_MS); the first drawable window seeds it. Later windows add points
 * after the last one, and points before the first one, because on a slow
 * connection live points arrive before the history. Anything older than
 * SPARKLINE_WINDOW_MS is dropped.
 */
export function ingestSparklineData(key: string, data: SparklinePoint[], now: number): void {
  if (data.length === 0) return;

  const prev = seriesByKey.get(key);
  const latest = data[data.length - 1].timestamp;

  if (!prev || prev.phase !== 'seeded') {
    if (now - latest > MAX_SEED_AGE_MS) {
      if (prev?.phase !== 'waiting') {
        seriesByKey.set(key, { points: prev?.points ?? EMPTY, maxTs: prev?.maxTs ?? 0, phase: 'waiting' });
      }
      return;
    }
    const cutoff = latest - SPARKLINE_WINDOW_MS;
    seriesByKey.set(key, { points: data.filter((d) => d.timestamp >= cutoff), maxTs: latest, phase: 'seeded' });
    return;
  }

  const maxTs = Math.max(latest, prev.maxTs);
  const cutoff = maxTs - SPARKLINE_WINDOW_MS;
  const firstTs = prev.points[0]?.timestamp ?? 0;
  const earlier = data.filter((d) => d.timestamp >= cutoff && d.timestamp <= firstTs - HISTORY_STEP_MS);
  const later = data.filter((d) => d.timestamp > prev.maxTs);
  if (earlier.length === 0 && later.length === 0) return;
  seriesByKey.set(key, {
    points: [...earlier, ...prev.points, ...later].filter((d) => d.timestamp >= cutoff),
    maxTs,
    phase: 'seeded',
  });
}

export function subscribeSparkline(key: string, callback: () => void): () => void {
  const timer = evictionTimers.get(key);
  if (timer) {
    clearTimeout(timer);
    evictionTimers.delete(key);
  }

  let subscribers = subscribersByKey.get(key);
  if (!subscribers) {
    subscribers = new Set();
    subscribersByKey.set(key, subscribers);
  }
  subscribers.add(callback);

  return () => {
    subscribers.delete(callback);
    if (subscribers.size > 0) return;
    subscribersByKey.delete(key);
    evictionTimers.set(
      key,
      setTimeout(() => {
        seriesByKey.delete(key);
        evictionTimers.delete(key);
      }, EVICTION_GRACE_MS),
    );
  };
}

/** Test-only: clear all accumulator and subscriber state. */
export function resetSparklineStore(): void {
  seriesByKey.clear();
  subscribersByKey.clear();
  evictionTimers.forEach(clearTimeout);
  evictionTimers.clear();
}
