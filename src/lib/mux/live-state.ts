import { SILENCE_LIMIT_MS } from '@/lib/mux/keepalive';

/** `idle` has no topic to receive, `unreached` never worked since the page was opened, `lost` worked before. */
export type LiveState = 'idle' | 'live' | 'unreached' | 'lost';

export const LIVE_STATE_SETTLE_SECONDS = 10;
const TICK_MS = 1000;
const LATE_TICK_MS = 3 * TICK_MS;

/**
 * Reports a connection state only once it has held for 10 seconds, so a short restart of the server shows nothing.
 * `onSilent` runs when no frame came for `SILENCE_LIMIT_MS`: a server that loses power closes no socket.
 */
export class LiveStateTracker {
  private readonly listeners = new Set<() => void>();
  private state: LiveState = 'idle';
  private settled: LiveState | null = null;
  private everLive = false;
  private heldSeconds = 0;
  private silentSeconds = 0;
  private heardWhileHeld = false;
  private lastTick = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly onSilent?: () => void) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The current state, or null while it has not held for 10 seconds yet. */
  readonly getSettled = (): LiveState | null => {
    // After a sleep a render can come before the first tick, and a connection from before it proves nothing.
    if (this.settled === 'live' && this.isLate()) return null;
    return this.settled;
  };

  /** Call for every frame the server sends. */
  setLive(): void {
    this.silentSeconds = 0;
    this.heardWhileHeld = true;
    this.everLive = true;
    this.enter('live');
  }

  setConnecting(): void {
    this.silentSeconds = 0;
    this.setDown();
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

  /** Measures the 10 seconds of the current state again, for when what held it up is gone. */
  readonly settleAgain = (): void => {
    this.hold(this.state);
  };

  private isLate(): boolean {
    return Date.now() - this.lastTick > LATE_TICK_MS;
  }

  private enter(next: LiveState): void {
    if (next !== this.state) this.hold(next);
  }

  private hold(next: LiveState): void {
    this.state = next;
    this.heldSeconds = 0;
    if (this.ticker !== null) clearInterval(this.ticker);
    this.ticker = null;
    this.setSettled(null);
    if (next === 'idle') return;
    this.lastTick = Date.now();
    this.ticker = setInterval(() => { this.tick(); }, TICK_MS);
  }

  private tick(): void {
    const late = this.isLate();
    this.lastTick = Date.now();
    // Nothing is received or retried while a laptop sleeps, so that time must not count.
    if (late) {
      this.heldSeconds = 0;
      this.silentSeconds = 0;
      this.heardWhileHeld = false;
      if (this.state === 'live') this.setSettled(null);
      return;
    }
    this.silentSeconds++;
    if (this.silentSeconds * TICK_MS >= SILENCE_LIMIT_MS) {
      this.silentSeconds = 0;
      this.onSilent?.();
      return;
    }
    if (this.settled !== null) return;
    // A hidden tab retries late.
    this.heldSeconds = document.visibilityState === 'hidden' ? 0 : this.heldSeconds + 1;
    if (this.heldSeconds < LIVE_STATE_SETTLE_SECONDS) return;
    if (this.state === 'live' && !this.heardWhileHeld) return;
    this.setSettled(this.state);
  }

  private setSettled(next: LiveState | null): void {
    if (next === this.settled) return;
    this.settled = next;
    for (const listener of this.listeners) listener();
  }
}
