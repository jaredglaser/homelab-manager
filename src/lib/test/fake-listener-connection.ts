import { mock } from 'bun:test';
import type { ConnectListener, ListenerHandlers } from '@/lib/database/pg-listener';

export interface FakeListenerConnection {
  connect: ConnectListener;
  query: ReturnType<typeof mock<(sql: string) => Promise<void>>>;
  close: ReturnType<typeof mock<() => undefined>>;
  listened: () => string[];
  notify: (channel: string, payload?: string) => void;
  fail: (err?: Error) => void;
}

export function fakeListenerConnection(): FakeListenerConnection {
  const connected: ListenerHandlers[] = [];
  const query = mock<(sql: string) => Promise<void>>(() => Promise.resolve());
  const close = mock(() => undefined);
  return {
    connect: (handlers) => {
      connected.push(handlers);
      return Promise.resolve({ query, close });
    },
    query,
    close,
    listened: () => query.mock.calls.map(([sql]) => sql).filter((sql) => sql.startsWith('LISTEN ')),
    notify: (channel, payload) => {
      for (const handlers of connected) handlers.onNotification({ processId: 1, channel, payload });
    },
    fail: (err = new Error('Connection terminated unexpectedly')) => {
      for (const handlers of connected) handlers.onError(err);
    },
  };
}
