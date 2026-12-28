/** `idle` has no topic to receive, `unreached` never worked since the page was opened, `lost` worked before. */
export type LiveState = 'idle' | 'live' | 'unreached' | 'lost';

export const LIVE_STATE_SETTLE_SECONDS = 10;
const TICK_MS = 1000;
const LATE_TICK_MS = 3 * TICK_MS;

/** Reports a connection state only once it has held for 10 seconds, so a short restart of the server shows nothing. */
export class LiveStateTracker {
  private readonly listeners = new Set<() => void>();
  private state: LiveState = 'idle';
  private settled: LiveState | null = null;
  private everLive = false;
  private ticker: ReturnType<typeof setInterval> | null = null;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The current state, or null while it has not held for 10 seconds yet. */
  readonly getSettled = (): LiveState | null => this.settled;

  setLive(): void {
    this.everLive = true;
    this.enter('live');
  }

  setDown(): void {
    this.enter(this.everLive ? 'lost' : 'unreached');
  }

  setIdle(): void {
    this.enter('idle');
  }

  reset(): void {
    this.everLive = false;
    this.setIdle();
  }

  private enter(next: LiveState): void {
    if (next === this.state) return;
    this.state = next;
    this.stopTicker();
    this.setSettled(null);
    if (next !== 'idle') this.startTicker();
  }

  private startTicker(): void {
    let seconds = 0;
    let lastTick = Date.now();
    this.ticker = setInterval(() => {
      const now = Date.now();
      // A hidden tab or a sleeping laptop retries late or not at all, so that time must not count as a lost connection.
      const missedTime = document.visibilityState === 'hidden' || now - lastTick > LATE_TICK_MS;
      lastTick = now;
      seconds = missedTime ? 0 : seconds + 1;
      if (seconds < LIVE_STATE_SETTLE_SECONDS) return;
      this.stopTicker();
      this.setSettled(this.state);
    }, TICK_MS);
  }

  private stopTicker(): void {
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
  }

  private setSettled(next: LiveState | null): void {
    if (next === this.settled) return;
    this.settled = next;
    for (const listener of this.listeners) listener();
  }
}
