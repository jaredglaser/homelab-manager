import type { Notification, Pool } from 'pg';
import { backoffDelayMs } from '@/lib/utils/backoff';
import { abortableSleep } from '@/lib/utils/abortable-sleep';
import { isDatabaseAway } from '@/lib/database/database-away';
import { withTimeLimit } from '@/lib/database/query-time-limit';

export interface ListenerConnection {
  query(sql: string): Promise<void>;
  /** Ends the connection, or only leaves it while others share it. An ended one must not go back to a pool, where it would keep its LISTENs. */
  close(): void;
}

export interface ListenerHandlers {
  onNotification: (message: Notification) => void;
  /** The connection is lost. */
  onError: (err: Error) => void;
}

export type ConnectListener = (handlers: ListenerHandlers) => Promise<ListenerConnection>;

export interface PgListenerOptions {
  name: string;
  channels: readonly string[];
  connect: ConnectListener;
  onNotification: (channel: string, payload: string | undefined) => void;
  /**
   * Runs after every successful LISTEN, so a change committed while disconnected is read again. Runs never
   * overlap: LISTENs during a run add one more run after it. A run that throws is retried with backoff while
   * LISTEN stays in place.
   */
  onListening: () => void | Promise<void>;
  /** Aborting closes the ListenerConnection and stops reconnecting. */
  signal: AbortSignal;
}

export interface PgListener {
  /**
   * Resolved by the first successful LISTEN. Rejected by an abort before it, or by an error the database answered with.
   * Waits while the database cannot be reached. Retrying goes on after a rejection.
   */
  firstListen: Promise<void>;
  /** Resolves once the signal has aborted, the connection is closed and a running resync has settled. */
  done: Promise<void>;
  /** Runs the resync again, or retries a failed one now, while LISTEN is in place. Otherwise the next LISTEN runs it. */
  requestResync: () => void;
}

const BACKOFF = { baseMs: 500, capMs: 5_000 };

const ignore = () => undefined;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function connectPooledListener(pool: Pick<Pool, 'connect'>, handlers: ListenerHandlers): Promise<ListenerConnection> {
  const client = await pool.connect();
  client.on('notification', handlers.onNotification);
  client.on('error', handlers.onError);
  return {
    query: async (sql) => {
      await client.query(sql);
    },
    close: () => {
      client.removeAllListeners();
      // A terminated connection can emit a second error (57P01, then "Connection terminated unexpectedly"), and an unheard error crashes the process.
      client.on('error', ignore);
      client.release(true);
    },
  };
}

interface SharedConnection {
  opened: Promise<ListenerConnection>;
  members: Set<ListenerHandlers>;
  lastQuery: Promise<void>;
  lost: Error | null;
  ended: boolean;
}

/**
 * Gives every caller a ListenerConnection of its own that runs on one database connection. That connection opens for
 * the first caller and ends when the last one closes. A LISTEN stays in place until then, so a caller also gets
 * notifications of channels that others listen on.
 */
export class SharedListener {
  private current: SharedConnection | null = null;

  constructor(private readonly open: ConnectListener) {}

  async connect(handlers: ListenerHandlers): Promise<ListenerConnection> {
    const shared = (this.current ??= this.start());
    const member = { ...handlers };
    shared.members.add(member);
    const connection = await shared.opened;
    return {
      query: (sql) => {
        // pg wants one query at a time on a client.
        const query = shared.lastQuery.then(async () => {
          if (shared.lost) throw shared.lost;
          await withTimeLimit(connection.query(sql));
        });
        // A connection can go silent without an error event. Only an unanswered query shows it, so all callers reconnect.
        shared.lastQuery = query.catch((err: unknown) => this.lose(shared, err instanceof Error ? err : new Error(String(err))));
        return query;
      },
      close: () => {
        shared.members.delete(member);
        if (shared.members.size === 0) this.end(shared);
      },
    };
  }

  close(): void {
    if (this.current) this.end(this.current);
  }

  private start(): SharedConnection {
    const shared: SharedConnection = {
      opened: this.open({
        onNotification: (message) => {
          for (const member of [...shared.members]) member.onNotification(message);
        },
        onError: (err) => this.lose(shared, err),
      }),
      members: new Set(),
      lastQuery: Promise.resolve(),
      lost: null,
      ended: false,
    };
    shared.opened.catch(() => this.forget(shared));
    return shared;
  }

  private lose(shared: SharedConnection, err: Error): void {
    this.forget(shared);
    if (shared.lost) return;
    shared.lost = err;
    for (const member of [...shared.members]) member.onError(err);
  }

  /** The next connect() opens a new connection. */
  private forget(shared: SharedConnection): void {
    if (this.current === shared) this.current = null;
  }

  private end(shared: SharedConnection): void {
    this.forget(shared);
    if (shared.ended) return;
    shared.ended = true;
    shared.opened.then((connection) => connection.close(), ignore);
  }
}

/** Listens on `channels` until `signal` aborts, reconnecting with backoff whenever the connection is lost. */
export function listenWithReconnect(options: PgListenerOptions): PgListener {
  const { signal } = options;
  let resolveFirst!: () => void;
  let rejectFirst!: (err: unknown) => void;
  const firstListen = new Promise<void>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  firstListen.catch(ignore);
  const rejectOnAbort = () => rejectFirst(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const settled = () => signal.removeEventListener('abort', rejectOnAbort);
  firstListen.then(settled, settled);
  if (signal.aborted) rejectOnAbort();
  else signal.addEventListener('abort', rejectOnAbort, { once: true });
  const { done, requestResync } = run(options, resolveFirst, rejectFirst);
  return { firstListen, done, requestResync };
}

function run(
  options: PgListenerOptions,
  listened: () => void,
  failed: (err: unknown) => void,
): { done: Promise<void>; requestResync: () => void } {
  const { name, signal, onListening } = options;
  const aborted = () => signal.aborted;
  let failures = 0;
  let resyncFailures = 0;
  let connected = false;
  const resyncs = { running: null as Promise<void> | null, again: false, wake: ignore as () => void };
  const waitToRetry = async (attempt: number) => {
    const woken = new AbortController();
    resyncs.wake = () => woken.abort();
    await abortableSleep(backoffDelayMs(attempt, BACKOFF), AbortSignal.any([signal, woken.signal])).catch(ignore);
    resyncs.wake = ignore;
  };
  // Not awaited by the listen loop, so a connection lost during a slow resync still reconnects.
  const resync = () => {
    if (resyncs.running) {
      resyncs.again = true;
      resyncs.wake();
      return;
    }
    resyncs.running = (async () => {
      const requestedAgain = () => resyncs.again;
      let attempt = 0;
      do {
        resyncs.again = false;
        try {
          await onListening();
          resyncFailures = 0;
          attempt = 0;
        } catch (err) {
          if (resyncFailures++ === 0) console.error(`[${name}] Resync after LISTEN failed, retrying: ${describeError(err)}`);
          console.debug(`[${name}] Resync failure:`, err);
          if (connected && !requestedAgain() && !aborted()) {
            await waitToRetry(attempt++);
            if (connected) resyncs.again = true;
          }
        }
      } while (requestedAgain() && !aborted());
      resyncs.running = null;
    })();
  };
  const disconnected = () => {
    connected = false;
    resyncs.wake();
  };

  const done = (async () => {
    try {
      while (!signal.aborted) {
        try {
          const lostWith = await listenOnce(options, () => {
            if (failures > 0) console.info(`[${name}] Listening again after the database came back`);
            failures = 0;
            connected = true;
            listened();
            resync();
          });
          disconnected();
          if (aborted()) return;
          console.error(`[${name}] Listener connection lost, reconnecting: ${describeError(lostWith)}`);
        } catch (err) {
          disconnected();
          if (aborted()) return;
          if (!isDatabaseAway(err)) failed(err);
          if (failures === 0) console.error(`[${name}] Failed to listen, retrying: ${describeError(err)}`);
        }
        try {
          await abortableSleep(backoffDelayMs(failures++, BACKOFF), signal);
        } catch {
          return;
        }
      }
    } finally {
      await resyncs.running;
    }
  })();
  return {
    done,
    requestResync: () => {
      if (connected && !aborted()) resync();
    },
  };
}

async function listenOnce(options: PgListenerOptions, markListening: () => void): Promise<Error | null> {
  const { channels, connect, onNotification, signal } = options;
  let closed = false;
  let end!: (err: Error | null) => void;
  const ended = new Promise<Error | null>((resolve) => {
    end = resolve;
  });
  const connection = await connect({
    onNotification: (message) => {
      if (!closed && channels.includes(message.channel)) onNotification(message.channel, message.payload);
    },
    onError: end,
  });
  const close = () => {
    if (closed) return;
    closed = true;
    connection.close();
  };
  const onAbort = () => {
    close();
    end(null);
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal.aborted) return null;
    for (const channel of channels) await connection.query(`LISTEN ${channel}`);
    markListening();
    return await ended;
  } finally {
    signal.removeEventListener('abort', onAbort);
    close();
  }
}
