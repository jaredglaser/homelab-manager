import type { DatabaseClient } from '@/lib/clients/database-client';
import type { WorkerConfig } from '@/lib/config/worker-config';
import { isDatabaseAway } from '@/lib/database/database-away';
import { withTimeLimit } from '@/lib/database/query-time-limit';
import { StatsRepository } from '@/lib/database/repositories/stats-repository';
import { abortableSleep } from '@/lib/utils/abortable-sleep';
import { backoffDelayMs } from '@/lib/utils/backoff';

const MAX_BACKOFF_EXPONENT = 5; // max 32s
const MAX_BACKOFF_MS = 30_000;
const BASE_BACKOFF_MS = 500;

// Floor below which a clean cycle end is treated as a failed connection, not a healthy
// refresh; otherwise an agent that returns 200 then immediately closes the stream drives
// a hot reconnect loop.
const MIN_HEALTHY_CYCLE_MS = 1000;

/** Abstract base for background stats collectors; implements AsyncDisposable for cleanup via `await using`. */
export abstract class BaseCollector implements AsyncDisposable {
  protected readonly abortController: AbortController;
  readonly signal: AbortSignal;

  private consecutiveErrors = 0;
  private _dockerDebugLogging = false;
  private _dbFlushDebugLogging = false;
  private _repository: StatsRepository | undefined;
  protected databaseAway = false;
  private wakeController = new AbortController();

  constructor(
    protected readonly db: DatabaseClient | undefined,
    protected readonly config: WorkerConfig | undefined,
    abortController?: AbortController,
  ) {
    this.abortController = abortController ?? new AbortController();
    this.signal = this.abortController.signal;
  }

  abstract readonly name: string;

  /** Built lazily so collectors without a DatabaseClient (e.g. ContainerInventoryCollector) don't need one. */
  protected get repository(): StatsRepository {
    if (!this.db) {
      throw new Error(`${this.constructor.name} has no DatabaseClient to build a StatsRepository from`);
    }
    if (!this._repository) {
      this._repository = new StatsRepository(this.db.getPool());
    }
    return this._repository;
  }

  /** Single collection cycle: connect, stream rows via repository, return only when aborted, erroring, or needing a refresh. */
  protected abstract collect(): Promise<void>;

  /** Runs the collection loop until aborted, reconnecting with exponential backoff on errors. */
  async run(): Promise<void> {
    console.log(`[${this.name}] Starting collection`);
    let cycleCount = 0;

    while (!this.signal.aborted) {
      try {
        cycleCount++;
        this.debugLog(`[${this.name}] Starting collection cycle #${cycleCount}`);
        const t0 = performance.now();

        await this.collect();

        if (this.signal.aborted) break;

        const elapsedMs = performance.now() - t0;
        if (elapsedMs >= MIN_HEALTHY_CYCLE_MS) {
          // Healthy-length cycle (e.g. a container-change refresh); reconnect immediately.
          this.debugLog(
            `[${this.name}] Collection ended after ${(elapsedMs / 1000).toFixed(1)}s` +
            ` (cycle #${cycleCount}), reconnecting immediately...`
          );
          this.consecutiveErrors = 0;
        } else {
          // Ended almost instantly: throttle like an error (see MIN_HEALTHY_CYCLE_MS).
          this.consecutiveErrors++;
          this.debugLog(
            `[${this.name}] Collection ended after only ${Math.round(elapsedMs)}ms` +
            ` (cycle #${cycleCount}); backing off`
          );
          if (!(await this.backoffSleep())) break;
        }
      } catch (err) {
        // Only the lifecycle signal ends run(): a cycle a subclass aborts to reconnect also throws an AbortError.
        if (this.signal.aborted) {
          break;
        }

        this.consecutiveErrors++;
        if (!isDatabaseAway(err)) this.logCollectionError(err, cycleCount);
        if (!(await this.backoffSleep(this.retryFloorMs(err)))) break;
      }
    }

    console.log(`[${this.name}] Stopped gracefully after ${cycleCount} cycles`);
  }

  private logCollectionError(err: unknown, cycleCount: number): void {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errCode = (err as any)?.code || 'unknown';
    console.error(
      `[${this.name}] Collection error (cycle #${cycleCount}):` +
      ` code=${errCode} message=${errMsg}`
    );
  }

  /**
   * Every database call of a collector goes through here. Collectors write several times a second, so an outage logs one
   * line when it starts and one when the database answers again, and callers must not log an error for which
   * isDatabaseAway is true. The time limit is for a database machine that loses power: a query already sent to it
   * otherwise waits for minutes, also after the machine is back.
   */
  protected async useDatabase<T>(work: () => Promise<T>, { timeLimit = true } = {}): Promise<T> {
    try {
      const result = await (timeLimit ? withTimeLimit(work()) : work());
      this.recordDatabaseAnswer();
      return result;
    } catch (err) {
      if (!isDatabaseAway(err)) {
        this.recordDatabaseAnswer();
      } else if (!this.databaseAway) {
        this.databaseAway = true;
        console.error(`[${this.name}] The database does not answer, so new data is lost until it is back: ${err instanceof Error ? err.message : String(err)}`);
      }
      throw err;
    }
  }

  private recordDatabaseAnswer(): void {
    if (!this.databaseAway) return;
    this.databaseAway = false;
    console.info(`[${this.name}] The database answers again`);
  }

  /** Sleeps for the current backoff window, or at least `floorMs`. Returns false if aborted during the sleep, true when woken early. */
  private async backoffSleep(floorMs = 0): Promise<boolean> {
    const backoffMs = Math.max(floorMs, backoffDelayMs(this.consecutiveErrors, {
      baseMs: BASE_BACKOFF_MS,
      capMs: MAX_BACKOFF_MS,
      maxExponent: MAX_BACKOFF_EXPONENT,
    }));
    this.debugLog(`[${this.name}] Retrying in ${backoffMs}ms (attempt ${this.consecutiveErrors})...`);
    const wake = this.wakeController.signal;
    try {
      if (!wake.aborted) await abortableSleep(backoffMs, AbortSignal.any([this.signal, wake]));
      return true;
    } catch {
      return !this.signal.aborted;
    } finally {
      if (wake.aborted) this.wakeController = new AbortController();
    }
  }

  /** The shortest wait before retrying after `err`. Collectors override it for failures a quick retry cannot fix. */
  protected retryFloorMs(_err: unknown): number {
    return 0;
  }

  /** Ends a backoff wait now, for a retry the user asked for. A wake that arrives mid-attempt makes the next backoff return at once, unless the collector calls `clearWake` first. */
  wake(): void {
    this.wakeController.abort();
  }

  /** Drops a wake that a working session made moot, so a failure days later still waits out its retry floor. */
  protected clearWake(): void {
    if (this.wakeController.signal.aborted) this.wakeController = new AbortController();
  }

  stop(): void {
    if (!this.signal.aborted) {
      this.abortController.abort(new DOMException('Collector stopped', 'AbortError'));
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.stop();
  }

  /** Reset the error counter after a successful connection */
  protected resetBackoff(): void {
    this.consecutiveErrors = 0;
  }

  /** Enable or disable Docker debug logging at runtime via developer settings */
  set dockerDebugLogging(enabled: boolean) {
    this._dockerDebugLogging = enabled;
  }

  /** Enable or disable database flush debug logging at runtime via developer settings */
  set dbFlushDebugLogging(enabled: boolean) {
    this._dbFlushDebugLogging = enabled;
  }

  protected debugLog(message: string): void {
    if (this._dockerDebugLogging) {
      console.log(message);
    }
  }

  protected dbDebugLog(message: string): void {
    if (this._dbFlushDebugLogging) {
      console.log(message);
    }
  }
}
