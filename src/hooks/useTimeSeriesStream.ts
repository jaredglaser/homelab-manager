import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { z } from 'zod';
import { useMuxChannel, type MuxChannel } from '@/lib/mux/use-mux-channel';
import { useTimeSeriesBuffer } from './timeSeriesStream/useTimeSeriesBuffer';
import { useVisibilityRefresh } from './timeSeriesStream/useVisibilityRefresh';
import { useLatestByEntity } from './timeSeriesStream/useLatestByEntity';
import { useArrivals } from './timeSeriesStream/useArrivals';
import type { RowAccessors } from './timeSeriesStream/types';

const STALE_CHECK_INTERVAL_MS = 5000;
const PRELOAD_TIMEOUT_MS = 8000;
const PRELOAD_RETRY_MS = 5000;
export const VISIBILITY_REFRESH_COOLDOWN_MS = 5000;
const STALE_INITIAL_DATA_MS = 1500;
const MAX_DROPPED_EVENTS = 50;

/** A gap where the server shed live rows under backpressure. */
export interface DroppedEvent {
  topic: string;
  count: number;
  at: number;
}

interface UseTimeSeriesStreamOptions<TSchema extends z.ZodType<unknown[]>, TRow> {
  /** Mux channel for the stats topic, reviving `preloadFn`/`initialData` rows so both paths land on the same shape. */
  channel: MuxChannel<TSchema, TRow[]>;
  /** Fetches historical rows (e.g. bucketed history) to seed the buffer, in the channel's raw wire shape. */
  preloadFn: () => Promise<z.infer<TSchema>>;
  getKey: (row: TRow) => string;
  getTime: (row: TRow) => number;
  getEntity: (row: TRow) => string;
  windowSeconds?: number;
  updateIntervalMs?: number;
  refreshIntervalMs?: number;
  /** Cached preload (e.g. TanStack Query) for synchronous seed, in the channel's raw wire shape; refetched if older than ~1.5s. */
  initialData?: z.infer<TSchema>;
  /** False while nothing should report, such as before the first host is added: then missing rows are not stale. */
  expectsRows?: boolean;
  debug?: boolean;
}

interface UseTimeSeriesStreamResult<TRow> {
  rows: TRow[];
  latestByEntity: Map<string, TRow>;
  isConnected: boolean;
  error: Error | null;
  hasData: boolean;
  isStale: boolean;
  /** Entities that got no new row for ~30s while their old rows may still be in `rows`. */
  staleEntities: ReadonlySet<string>;
  /** Cumulative count of live rows the server shed under backpressure. */
  dropCount: number;
  /** Gap markers for shed frames, oldest first. Each records the topic, how many rows were lost, and when the gap was observed. */
  droppedEvents: DroppedEvent[];
}

/**
 * Time-windowed stream that preloads historical rows and merges subsequent WebSocket updates.
 * Composes the buffer, visibility refresh, and latest-by-entity sub-hooks; owns preload,
 * periodic refresh, and stale detection. `preloadFn`/`initialData` are revived here (when
 * the channel defines `revive`) so they land on the same row shape WebSocket messages already arrive in.
 *
 * @param options.channel - Mux channel for the stats topic (`src/lib/channels/*-stats.ts`).
 * @param options.preloadFn - Fetches historical rows (e.g. bucketed history) to seed the buffer.
 * @param options.getKey - Row key used for dedup against preload/WebSocket overlap.
 * @param options.getTime - Row timestamp (ms epoch); drives sort and eviction.
 * @param options.getEntity - Entity identifier driving the `latestByEntity` map.
 * @param options.windowSeconds - Retention window in seconds; rows beyond it are evicted (default 60).
 * @param options.updateIntervalMs - Mux flush cadence in ms (default 1000).
 * @param options.refreshIntervalMs - If set, periodic re-preload cadence in ms; keeps long-lived buffers bounded.
 * @param options.initialData - Cached preload (e.g. TanStack Query) for synchronous seed; refetched if older than ~1.5s.
 * @param options.expectsRows - Whether anything should report; the 30s without a row count from when it turns true.
 * @param options.debug - Logs preload and refresh activity.
 *
 * @returns Stream state:
 *   - `rows`: sorted ascending by time, within the window
 *   - `latestByEntity`: latest row per entity, structurally shared so reference equality skips work downstream
 *   - `isConnected`: true once the server has answered on this socket
 *   - `error`: composed in preference order (channel error, i.e. serviceError, then preloadError)
 *   - `hasData`: true after the first seed or WebSocket flush
 *   - `isStale`: true when no new row has arrived for ~30s (re-read history does not count)
 *   - `staleEntities`: the same per entity
 *   - `dropCount`: cumulative count of rows shed by the server under backpressure
 *   - `droppedEvents`: gap markers (topic, count, observed-at) for those shed frames
 */
export function useTimeSeriesStream<TSchema extends z.ZodType<unknown[]>, TRow>({
  channel,
  preloadFn,
  getKey,
  getTime,
  getEntity,
  windowSeconds = 60,
  updateIntervalMs = 1000,
  refreshIntervalMs,
  initialData,
  expectsRows = true,
  debug = false,
}: UseTimeSeriesStreamOptions<TSchema, TRow>): UseTimeSeriesStreamResult<TRow> {
  const accessorsRef = useRef<RowAccessors<TRow>>({ key: getKey, time: getTime, entity: getEntity });
  accessorsRef.current = { key: getKey, time: getTime, entity: getEntity };

  const preloadFnRef = useRef(preloadFn);
  preloadFnRef.current = preloadFn;

  const channelRef = useRef(channel);
  channelRef.current = channel;

  const { sortedRows, hasData, enqueue, replaceBuffer, resetFirstFlush } = useTimeSeriesBuffer<TRow, RowAccessors<TRow>>({
    accessorsRef,
    windowSeconds,
    updateIntervalMs,
  });

  const [preloadError, setPreloadError] = useState<Error | null>(null);
  const { staleEntities, isStale, recordLive, recordHistory, markStale, clearStale } = useArrivals<TRow>(accessorsRef, expectsRows);
  const [dropCount, setDropCount] = useState(0);
  const [droppedEvents, setDroppedEvents] = useState<DroppedEvent[]>([]);
  const preloadedRef = useRef(false);

  // Shared cooldown clock across preload, periodic refresh, and visibility refresh.
  const lastRefreshRef = useRef(0);

  const doRefreshRef = useRef<() => Promise<void>>(async () => {});
  doRefreshRef.current = async () => {
    let raw: z.infer<TSchema>;
    try {
      raw = await preloadFnRef.current();
    } catch {
      return; // caller will retry on the next interval / visibility event
    }
    const rows = channelRef.current.revive ? channelRef.current.revive(raw) : raw as TRow[];
    setPreloadError(null);
    const now = Date.now();
    lastRefreshRef.current = now;
    if (rows.length === 0) return;
    recordHistory(rows);
    const stats = replaceBuffer(rows, { mode: 'refresh', preserveLiveTail: true });

    if (debug) {
      console.log(
        `[useTimeSeriesStream] Buffer refresh: ${stats.bucketed} bucketed + ${stats.liveTail} live = ${stats.total} total`,
      );
    }
  };

  const initialDataRef = useRef(initialData);
  initialDataRef.current = initialData;

  useEffect(() => {
    if (preloadedRef.current) {
      // preloadFn changed after initial mount (window size changed) - re-fetch history.
      doRefreshRef.current().catch(() => {});
      return;
    }
    preloadedRef.current = true;

    const seedRows = (rows: TRow[]) => {
      if (rows.length === 0) return;
      recordHistory(rows);
      replaceBuffer(rows, { mode: 'seed' });
      lastRefreshRef.current = Date.now();
    };
    if (initialDataRef.current && initialDataRef.current.length > 0) {
      const revived = channelRef.current.revive
        ? channelRef.current.revive(initialDataRef.current)
        : initialDataRef.current as TRow[];
      seedRows(revived);
      // Cached data may be stale (e.g. navigated away and back). If the newest row
      // is behind now, schedule a refresh to fill the gap.
      let maxTime = 0;
      for (const r of revived) {
        const t = accessorsRef.current.time(r);
        if (t > maxTime) maxTime = t;
      }
      if (maxTime > 0 && Date.now() - maxTime > STALE_INITIAL_DATA_MS) {
        setTimeout(() => { doRefreshRef.current().catch(() => {}); }, 0);
      }
      return;
    }

    if (debug) console.log('[useTimeSeriesStream] Starting preload...');
    let preloadTimeoutId: ReturnType<typeof setTimeout> | undefined;
    const preloadTimeout = new Promise<never>((_, reject) => {
      preloadTimeoutId = setTimeout(() => reject(new Error('Stats stream unavailable')), PRELOAD_TIMEOUT_MS);
    });
    Promise.race([preloadFnRef.current(), preloadTimeout])
      .then((raw) => {
        if (preloadTimeoutId !== undefined) clearTimeout(preloadTimeoutId);
        const rows = channelRef.current.revive ? channelRef.current.revive(raw) : raw as TRow[];
        if (debug) console.log(`[useTimeSeriesStream] Preload complete: ${rows.length} rows`);
        seedRows(rows);
      })
      .catch((err) => {
        if (preloadTimeoutId !== undefined) clearTimeout(preloadTimeoutId);
        console.error('[useTimeSeriesStream] Failed to preload:', err);
        setPreloadError(err instanceof Error ? err : new Error(String(err)));
      });
  }, [preloadFn, debug, replaceBuffer, recordHistory]);

  const preloadErrorRef = useRef<Error | null>(null);
  preloadErrorRef.current = preloadError;

  const handleData = useCallback((incoming: TRow[]) => {
    if (preloadErrorRef.current !== null) setPreloadError(null);
    recordLive(incoming);
    enqueue(incoming);
  }, [enqueue, recordLive]);

  const handleDropped = useCallback((count: number) => {
    setDropCount((prev) => prev + count);
    setDroppedEvents((prev) => {
      const next = [...prev, { topic: channelRef.current.topic, count, at: Date.now() }];
      return next.length > MAX_DROPPED_EVENTS ? next.slice(next.length - MAX_DROPPED_EVENTS) : next;
    });
  }, []);

  // Keeps the buffer bounded at ~preload size regardless of how long the WebSocket stream has been running.
  // Without this, a 30-min window accumulates ~1800 raw rows/container.
  useEffect(() => {
    if (!refreshIntervalMs) return;
    const id = setInterval(() => { doRefreshRef.current().catch(() => {}); }, refreshIntervalMs);
    return () => clearInterval(id);
  }, [refreshIntervalMs]);

  // Without rows, such as on a ZFS page with no nodes, nothing else would clear the error once the server can load history again.
  useEffect(() => {
    if (!preloadError) return;
    let waitUntil = 0;
    const id = setInterval(() => {
      // A request that the server never answers must not end the retries, so only a recent one is waited for.
      if (Date.now() < waitUntil) return;
      waitUntil = Date.now() + PRELOAD_TIMEOUT_MS;
      void doRefreshRef.current().finally(() => { waitUntil = 0; });
    }, PRELOAD_RETRY_MS);
    return () => clearInterval(id);
  }, [preloadError]);

  useVisibilityRefresh({
    onRefresh: () => { doRefreshRef.current().catch(() => {}); },
    cooldownMs: VISIBILITY_REFRESH_COOLDOWN_MS,
    lastRefreshRef,
  });

  // The WebSocket does not replay missed history, so rows lost while disconnected need a re-preload.
  const onReconnect = useCallback(() => {
    // Re-arm the first-flush gate so the first frame paints even when the cooldown skips the refresh.
    resetFirstFlush();
    if (Date.now() - lastRefreshRef.current < VISIBILITY_REFRESH_COOLDOWN_MS) return;
    doRefreshRef.current().catch(() => {});
  }, [resetFirstFlush]);

  const { isConnected, error: channelError } = useMuxChannel<TSchema, TRow[]>(channel, {
    onData: handleData,
    onDropped: handleDropped,
    onReconnect,
    serviceErrorMessage: 'Stats stream unavailable',
  });

  const error = channelError ?? preloadError;

  const latestByEntity = useLatestByEntity<TRow>({
    rows: sortedRows,
    accessorsRef,
  });

  useEffect(() => {
    const id = setInterval(markStale, STALE_CHECK_INTERVAL_MS);
    return () => clearInterval(id);
  }, [markStale]);

  useLayoutEffect(clearStale, [sortedRows, clearStale]);

  return { rows: sortedRows, latestByEntity, isConnected, error, hasData, isStale, staleEntities, dropCount, droppedEvents };
}
