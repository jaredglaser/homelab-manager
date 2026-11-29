import { mock } from 'bun:test';
import type { Notification } from 'pg';
import type { ListenerConnection } from '@/lib/database/pg-listener';

export interface FakeListenerConnection {
  connection: ListenerConnection;
  query: ReturnType<typeof mock<(sql: string) => Promise<unknown>>>;
  close: ReturnType<typeof mock<() => undefined>>;
  listened: () => string[];
  notify: (channel: string, payload?: string) => void;
  fail: (err?: Error) => void;
}

export function fakeListenerConnection(): FakeListenerConnection {
  const notificationListeners: ((message: Notification) => void)[] = [];
  const errorListeners: ((err: Error) => void)[] = [];
  const query = mock<(sql: string) => Promise<unknown>>(() => Promise.resolve({ rows: [] }));
  const close = mock(() => undefined);
  return {
    connection: {
      query,
      close,
      onNotification: (listener) => notificationListeners.push(listener),
      onError: (listener) => errorListeners.push(listener),
    },
    query,
    close,
    listened: () => query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('LISTEN ')),
    notify: (channel, payload) => {
      for (const listener of notificationListeners) listener({ processId: 1, channel, payload });
    },
    fail: (err = new Error('Connection terminated unexpectedly')) => {
      for (const listener of errorListeners) listener(err);
    },
  };
}
