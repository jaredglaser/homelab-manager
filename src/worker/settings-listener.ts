import { Client } from 'pg';
import { connectionConfig, type DatabaseConfig } from '@/lib/clients/database-client';
import type { SettingsRepository } from '@/lib/database/repositories/settings-repository';
import {
  connectClientListener,
  listenWithReconnect,
  type ListenerConnection,
  type PgListener,
} from '@/lib/database/pg-listener';

export type SettingChangeHandler = (key: string, value: string | null) => void;

const SETTINGS_CHANNEL = 'settings_change';

interface UnreadKey {
  key: string;
  err: unknown;
}

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Listens for PostgreSQL NOTIFY on 'settings_change' and calls `onChange` when a watched key
 * changes, with the value read from the database. After every (re)LISTEN it reads every watched
 * key again, so a change made while the connection was down is still applied, and retries that
 * read with backoff while any key could not be read.
 *
 * Implements AsyncDisposable for use with `await using` / AsyncDisposableStack.
 */
export class SettingsListener implements AsyncDisposable {
  private readonly controller = new AbortController();
  private readonly onAbort = () => this.controller.abort();
  private listener: PgListener | null = null;
  /** Reads run one at a time, so an older read can never apply after a newer one. */
  private reads: Promise<void> = Promise.resolve();

  constructor(
    dbConfig: DatabaseConfig,
    private readonly settingsRepo: SettingsRepository,
    private readonly watchKeys: readonly string[],
    private readonly onChange: SettingChangeHandler,
    private readonly signal: AbortSignal,
    private readonly connect: () => Promise<ListenerConnection> = () =>
      connectClientListener(() => new Client(connectionConfig(dbConfig))),
  ) {}

  /**
   * Resolves once LISTEN is in place and every watched key has been read, or once shutdown stops it first.
   * Rejects if the first attempt fails.
   */
  async start(): Promise<void> {
    if (this.signal.aborted) this.controller.abort();
    else this.signal.addEventListener('abort', this.onAbort, { once: true });
    this.listener = listenWithReconnect({
      name: 'SettingsListener',
      channels: [SETTINGS_CHANNEL],
      connect: this.connect,
      onNotification: (_channel, key) => {
        if (!key || !this.watchKeys.includes(key)) return;
        void this.read([key]).then((unread) => {
          for (const { key: unreadKey, err } of unread) {
            console.error(`[SettingsListener] Could not read ${unreadKey}, keeping its current value:`, describe(err));
          }
        });
      },
      onListening: async () => {
        const unread = await this.read(this.watchKeys);
        if (unread.length > 0) {
          const keys = unread.map(({ key }) => key).join(', ');
          throw new Error(`Could not read ${keys}, keeping the current values: ${describe(unread[0].err)}`);
        }
      },
      signal: this.controller.signal,
    });
    await this.listener.firstListen.catch((err: unknown) => {
      if (!this.controller.signal.aborted) throw err;
    });
    await this.reads;
  }

  private read(keys: readonly string[]): Promise<UnreadKey[]> {
    const run = this.reads.then(() => this.apply(keys));
    this.reads = run.then(() => undefined);
    return run;
  }

  private async apply(keys: readonly string[]): Promise<UnreadKey[]> {
    const unread: UnreadKey[] = [];
    for (const key of keys) {
      if (this.controller.signal.aborted) break;
      let value: string | null;
      try {
        value = await this.settingsRepo.get(key);
      } catch (err) {
        unread.push({ key, err });
        continue;
      }
      try {
        this.onChange(key, value);
      } catch (err) {
        console.error(`[SettingsListener] Applying ${key} failed:`, describe(err));
      }
    }
    return unread;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.signal.removeEventListener('abort', this.onAbort);
    this.controller.abort();
    await this.listener?.done;
    await this.reads;
  }
}
