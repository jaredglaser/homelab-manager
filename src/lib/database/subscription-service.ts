import { databaseConnectionManager } from '@/lib/clients/database-client';
import { loadDatabaseConfig } from '@/lib/config/database-config';
import { StatsRepository, type LastReadTimes } from '@/lib/database/repositories/stats-repository';
import { backoffDelayMs } from '@/lib/utils/backoff';
import { proxmoxEntityKey } from '@/lib/utils/proxmox-overview-builder';

export type StatsSource = 'docker' | 'zfs' | 'proxmox';
interface PolledRow {
  entityId: string;
  time: number;
  row: unknown;
}
type StatsCallback = (rows: unknown[]) => void;
type StatsErrorCallback = () => void;
type LoadRowsFn = (source: StatsSource, since: Date, lastRead: LastReadTimes) => Promise<PolledRow[]>;

const POLL_INTERVAL_MS = 1000;
const POLL_TIMEOUT_MS = 5000;
/**
 * How far behind the server's clock a row may be and still be sent. A Docker agent whose clock is more than 5s
 * behind refuses the manager's token, so this leaves room for a slow write or a clock that drifts while connected.
 */
const LOOKBACK_MS = 30_000;
/** A row stored just before the first poll can be too new for the page's preload, so that poll sends it. */
const PRELOAD_OVERLAP_MS = 200;
const FAILURE_THRESHOLD = 3;
// Failures double the effective spacing (2s, 4s, 8s, capped at 10s) until a poll succeeds.
const MAX_BACKOFF_MS = 10_000;

async function withEntityIds<T extends { time: number }>(rows: Promise<T[]>, entityIdOf: (row: T) => string): Promise<PolledRow[]> {
  return (await rows).map((row) => ({ entityId: entityIdOf(row), time: row.time, row }));
}

/** Rebuilds the repo per call (not cached) so a DatabaseConnectionManager reconnect is picked up next tick. */
async function defaultLoadRows(source: StatsSource, since: Date, lastRead: LastReadTimes): Promise<PolledRow[]> {
  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  const repo = new StatsRepository(dbClient.getPool());
  switch (source) {
    case 'docker':
      return withEntityIds(repo.getDockerStatsSince(since, lastRead), (row) => `${row.host}/${row.container_id}`);
    case 'zfs':
      return withEntityIds(repo.getZFSStatsSince(since, lastRead), (row) => `${row.host}/${row.entity}`);
    case 'proxmox':
      return withEntityIds(repo.getProxmoxStatsSince(since, lastRead), proxmoxEntityKey);
  }
}

export interface StatsPollServiceDeps {
  loadRows?: LoadRowsFn;
}

/**
 * Shared poll service: one setInterval per source (docker, zfs), broadcasting to subscribed WebSocket clients.
 * Auto-starts on first subscriber per source, auto-stops when the last leaves.
 */
export class StatsPollService {
  private subscribers = new Map<StatsSource, Set<StatsCallback>>();
  private errorCallbacks = new Map<StatsSource, Set<StatsErrorCallback>>();
  private intervals = new Map<StatsSource, ReturnType<typeof setInterval>>();
  private consecutiveFailures = new Map<StatsSource, number>();
  private skipTicks = new Map<StatsSource, number>();
  private errorSignalled = new Set<StatsSource>();
  private stoppedSources = new Set<StatsSource>();
  // Sources with a poll still in flight, so a run of slow polls can't stack concurrent queries.
  private inFlight = new Set<StatsSource>();
  private readonly loadRows: LoadRowsFn;

  constructor(deps: StatsPollServiceDeps = {}) {
    this.loadRows = deps.loadRows ?? defaultLoadRows;
  }

  subscribe(source: StatsSource, callback: StatsCallback, onError?: StatsErrorCallback): () => void {
    let subs = this.subscribers.get(source);
    if (!subs) {
      subs = new Set();
      this.subscribers.set(source, subs);
    }
    subs.add(callback);

    if (onError) {
      let errCbs = this.errorCallbacks.get(source);
      if (!errCbs) {
        errCbs = new Set();
        this.errorCallbacks.set(source, errCbs);
      }
      errCbs.add(onError);
    }

    if (subs.size === 1) {
      this.startPolling(source);
    }

    return () => {
      subs!.delete(callback);
      if (onError) this.errorCallbacks.get(source)?.delete(onError);
      if (subs!.size === 0) {
        this.stopPolling(source);
        this.subscribers.delete(source);
      }
    };
  }

  private startPolling(source: StatsSource): void {
    this.stoppedSources.delete(source);
    const lastRead = new Map<string, number>();
    const startedAt = Date.now();
    let lastPolledAt: number | null = null;

    const poll = async () => {
      const subs = this.subscribers.get(source);
      if (!subs || subs.size === 0) return;

      const pendingSkips = this.skipTicks.get(source) ?? 0;
      if (pendingSkips > 0) {
        this.skipTicks.set(source, pendingSkips - 1);
        return;
      }

      if (this.inFlight.has(source)) return;
      this.inFlight.add(source);

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const polledAt = Date.now();
        const isFirstPoll = lastPolledAt === null;
        const since = (lastPolledAt ?? polledAt) - LOOKBACK_MS;

        const rowsPromise = this.loadRows(source, new Date(since), lastRead);

        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Poll timeout')), POLL_TIMEOUT_MS);
        });

        const rows = await Promise.race([rowsPromise, timeoutPromise]);

        this.consecutiveFailures.set(source, 0);
        this.skipTicks.delete(source);
        this.errorSignalled.delete(source);

        lastPolledAt = polledAt;
        for (const [entityId, time] of lastRead) {
          if (time <= since) lastRead.delete(entityId);
        }
        for (const { entityId, time } of rows) {
          lastRead.set(entityId, Math.max(time, lastRead.get(entityId) ?? time));
        }

        // The rest of what the first poll finds is history, which the page gets from its preload.
        const unsent = isFirstPoll ? rows.filter(({ time }) => time > startedAt - PRELOAD_OVERLAP_MS && time <= Date.now()) : rows;
        if (unsent.length === 0) return;
        const payload = unsent.map(({ row }) => row);
        for (const cb of subs) cb(payload);
      } catch (err) {
        console.error(`[StatsPollService] Poll failed for source "${source}":`, err);
        const failures = (this.consecutiveFailures.get(source) ?? 0) + 1;
        this.consecutiveFailures.set(source, failures);

        const backoffMs = backoffDelayMs(failures, { baseMs: POLL_INTERVAL_MS, capMs: MAX_BACKOFF_MS });
        // -1: the current (failing) tick already consumed one interval.
        this.skipTicks.set(source, backoffMs / POLL_INTERVAL_MS - 1);

        if (failures >= FAILURE_THRESHOLD && !this.errorSignalled.has(source)) {
          this.errorSignalled.add(source);
          const errCbs = this.errorCallbacks.get(source);
          if (errCbs) {
            for (const cb of errCbs) cb();
          }
        }
      } finally {
        // Clears the race's other timer so it doesn't leak past a successful poll.
        clearTimeout(timeoutId);
        this.inFlight.delete(source);
      }
    };

    void poll();
    this.intervals.set(source, setInterval(poll, POLL_INTERVAL_MS));
  }

  private stopPolling(source: StatsSource): void {
    this.stoppedSources.add(source);
    const intervalId = this.intervals.get(source);
    if (intervalId) {
      clearInterval(intervalId);
      this.intervals.delete(source);
    }
    this.consecutiveFailures.delete(source);
    this.skipTicks.delete(source);
    this.errorSignalled.delete(source);
    this.errorCallbacks.delete(source);
    this.inFlight.delete(source);
  }

  async stop(): Promise<void> {
    for (const source of this.intervals.keys()) {
      this.stopPolling(source);
    }
    this.subscribers.clear();
  }
}

export const statsPollService = new StatsPollService();
