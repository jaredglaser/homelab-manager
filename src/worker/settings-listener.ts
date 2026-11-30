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

/**
 * Listens for PostgreSQL NOTIFY on 'settings_change' and calls `onChange` when a watched key
 * changes, with the value read from the database. After every (re)LISTEN it reads every watched
 * key again, so a change made while the connection was down is still applied.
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
        if (key && this.watchKeys.includes(key)) void this.read([key]);
      },
      onListening: () => this.read(this.watchKeys),
      signal: this.controller.signal,
    });
    await this.listener.firstListen.catch((err: unknown) => {
      if (!this.controller.signal.aborted) throw err;
    });
    await this.reads;
  }

  private read(keys: readonly string[]): Promise<void> {
    const run = this.reads.then(() => this.apply(keys));
    this.reads = run;
    return run;
  }

  private async apply(keys: readonly string[]): Promise<void> {
    for (const key of keys) {
      if (this.controller.signal.aborted) return;
      let value: string | null;
      try {
        value = await this.settingsRepo.get(key);
      } catch (err) {
        console.error(`[SettingsListener] Could not read ${key}, keeping its current value:`, err instanceof Error ? err.message : err);
        continue;
      }
      try {
        this.onChange(key, value);
      } catch (err) {
        console.error(`[SettingsListener] Applying ${key} failed:`, err instanceof Error ? err.message : err);
      }
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.signal.removeEventListener('abort', this.onAbort);
    this.controller.abort();
    await this.listener?.done;
    await this.reads;
  }
}
