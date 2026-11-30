import type { Client, Notification, Pool } from 'pg';
import { backoffDelayMs } from '@/lib/utils/backoff';
import { abortableSleep } from '@/lib/utils/abortable-sleep';

export interface ListenerConnection {
  query(sql: string): Promise<void>;
  onNotification(listener: (message: Notification) => void): void;
  onError(listener: (err: Error) => void): void;
  /** Ends the connection. It must not go back to a pool, where it would keep its LISTENs. */
  close(): void;
}

export interface PgListenerOptions {
  name: string;
  channels: readonly string[];
  connect: () => Promise<ListenerConnection>;
  onNotification: (channel: string, payload: string | undefined) => void;
  /**
   * Runs after every successful LISTEN, so a change committed while disconnected is read again. Runs never
   * overlap: LISTENs during a run add one more run after it. A run that throws is retried with backoff while
   * LISTEN stays in place.
   */
  onListening: () => void | Promise<void>;
  /** Aborting ends the connection and stops reconnecting. */
  signal: AbortSignal;
}

export interface PgListener {
  /** Resolved by the first successful LISTEN, rejected by a failure or an abort before it. Retrying goes on either way. */
  firstListen: Promise<void>;
  /** Resolves once the signal has aborted, the connection is closed and a running resync has settled. */
  done: Promise<void>;
  /** Runs the resync again, or retries a failed one now, while LISTEN is in place. Otherwise the next LISTEN runs it. */
  requestResync: () => void;
}

const BACKOFF = { baseMs: 500, capMs: 30_000 };

const ignore = () => undefined;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type ListenerClient = Pick<Client, 'query' | 'on' | 'removeAllListeners'>;

function wrapClient(client: ListenerClient, end: () => void): ListenerConnection {
  return {
    query: async (sql) => {
      await client.query(sql);
    },
    onNotification: (listener) => {
      client.on('notification', listener);
    },
    onError: (listener) => {
      client.on('error', listener);
    },
    close: () => {
      client.removeAllListeners();
      // A terminated connection can emit a second error (57P01, then "Connection terminated unexpectedly"), and an unheard error crashes the process.
      client.on('error', ignore);
      end();
    },
  };
}

export async function connectPooledListener(pool: Pick<Pool, 'connect'>): Promise<ListenerConnection> {
  const client = await pool.connect();
  return wrapClient(client, () => client.release(true));
}

/** For a process with no pool to listen from, such as the worker. `createClient` runs once per connect, since a pg Client cannot reconnect. */
export async function connectClientListener(
  createClient: () => ListenerClient & Pick<Client, 'connect' | 'end'>,
): Promise<ListenerConnection> {
  const client = createClient();
  try {
    await client.connect();
  } catch (err) {
    client.on('error', ignore);
    client.end().catch(ignore);
    throw err;
  }
  return wrapClient(client, () => {
    client.end().catch(ignore);
  });
}

/** Holds one LISTEN connection on `channels` until `signal` aborts, reconnecting with backoff whenever it is lost. */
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
          failed(err);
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
  const connection = await connect();
  let closed = false;
  let end!: (err: Error | null) => void;
  const ended = new Promise<Error | null>((resolve) => {
    end = resolve;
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
  connection.onError((err) => end(err));
  connection.onNotification((message) => {
    if (!closed && channels.includes(message.channel)) onNotification(message.channel, message.payload);
  });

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
