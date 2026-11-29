import type { Notification, Pool } from 'pg';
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
  /** Log prefix. */
  name: string;
  channels: readonly string[];
  connect: () => Promise<ListenerConnection>;
  onNotification: (channel: string, payload: string | undefined) => void;
  /** Runs after every successful LISTEN, so a change committed while disconnected is read again. */
  onListening: () => void | Promise<void>;
  /** Aborting ends the connection and stops reconnecting. */
  signal: AbortSignal;
}

const BACKOFF = { baseMs: 500, capMs: 30_000 };

const ignoreLateError = () => undefined;

export async function connectPooledListener(pool: Pick<Pool, 'connect'>): Promise<ListenerConnection> {
  const client = await pool.connect();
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
      client.on('error', ignoreLateError);
      client.release(true);
    },
  };
}

/** Holds one LISTEN connection on `channels` until `signal` aborts, reconnecting with backoff whenever it is lost. */
export async function listenWithReconnect(options: PgListenerOptions): Promise<void> {
  const { name, signal } = options;
  const aborted = () => signal.aborted;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const lostWith = await listenOnce(options, () => {
        failures = 0;
      });
      if (aborted()) return;
      console.error(`[${name}] Listener connection lost, reconnecting:`, lostWith);
    } catch (err) {
      if (aborted()) return;
      console.error(`[${name}] Failed to listen, retrying:`, err);
    }
    try {
      await abortableSleep(backoffDelayMs(failures++, BACKOFF), signal);
    } catch {
      return;
    }
  }
}

async function listenOnce(options: PgListenerOptions, markListening: () => void): Promise<Error | null> {
  const { name, channels, connect, onNotification, onListening, signal } = options;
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
    try {
      await onListening();
    } catch (err) {
      console.error(`[${name}] Resync after LISTEN failed:`, err);
    }
    return await ended;
  } finally {
    signal.removeEventListener('abort', onAbort);
    close();
  }
}
