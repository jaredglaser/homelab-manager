import {
  HOSTS_NOTIFY_CHANNEL,
  type HostChangePayload,
} from '@/lib/database/repositories/host-repository';
import {
  listenWithReconnect,
  type ConnectListener,
  type PgListener,
} from '@/lib/database/pg-listener';
import { connectServerListener } from '@/lib/database/snapshot-broadcaster';

export type HostChangeHandler = (payload: HostChangePayload | null) => void | Promise<void>;

/**
 * Listens for PostgreSQL NOTIFY on one channel, `managed_hosts_change` by default or
 * `proxmox_connections_change` for the Proxmox connections, and invokes `onChange` so the
 * worker can reconcile its collectors without being restarted. The payload is informational.
 * The receiver should re-read its table and diff against current state so out-of-band SQL
 * changes (and dropped notifies) are tolerated.
 *
 * After every reconnect it dispatches a null payload so the worker runs a full reconcile and
 * catches up on changes made while the connection was down. A failed reconcile is retried with
 * backoff until it works.
 *
 * Implements AsyncDisposable for use with `await using` / AsyncDisposableStack.
 */
export class HostsListener implements AsyncDisposable {
  private readonly controller = new AbortController();
  private readonly onAbort = () => this.controller.abort();
  private listener: PgListener | null = null;

  constructor(
    private readonly onChange: HostChangeHandler,
    private readonly signal: AbortSignal,
    private readonly channel: string = HOSTS_NOTIFY_CHANNEL,
    private readonly connect: ConnectListener = connectServerListener,
  ) {}

  /**
   * Resolves once LISTEN is in place, so a reconcile that follows misses no change, or once shutdown stops it first.
   * Waits while the database cannot be reached, and rejects when it answers with an error.
   */
  async start(): Promise<void> {
    if (this.signal.aborted) this.controller.abort();
    else this.signal.addEventListener('abort', this.onAbort, { once: true });
    let listenedBefore = false;
    this.listener = listenWithReconnect({
      name: `HostsListener ${this.channel}`,
      channels: [this.channel],
      connect: this.connect,
      onNotification: (_channel, payload) => {
        this.dispatch(payload ?? null).catch((err: unknown) => {
          console.error('[HostsListener] onChange failed, trying again:', err instanceof Error ? err.message : err);
          this.requestResync();
        });
      },
      onListening: async () => {
        if (!listenedBefore) {
          listenedBefore = true;
          return;
        }
        await this.dispatch(null);
      },
      signal: this.controller.signal,
    });
    await this.listener.firstListen.catch((err: unknown) => {
      if (!this.controller.signal.aborted) throw err;
    });
  }

  /** Like `start`, and then runs `onChange` once. When that fails, it is retried until it works. */
  async startAndReconcile(): Promise<void> {
    await this.start();
    await this.dispatch(null).catch((err: unknown) => {
      console.error(`[HostsListener] The first run for ${this.channel} failed, trying again:`, err instanceof Error ? err.message : err);
      this.requestResync();
    });
  }

  /** Runs `onChange` with a null payload now, and retries it with backoff until it works. */
  requestResync(): void {
    this.listener?.requestResync();
  }

  private async dispatch(rawPayload: string | null): Promise<void> {
    let parsed: HostChangePayload | null = null;
    if (rawPayload) {
      try {
        const obj = JSON.parse(rawPayload) as Partial<HostChangePayload>;
        if (
          (obj.op === 'add' || obj.op === 'update' || obj.op === 'remove') &&
          typeof obj.name === 'string'
        ) {
          parsed = { op: obj.op, name: obj.name };
        }
      } catch {
        // Malformed payloads still fall through to a reconcile so we never
        // miss a change due to one bad notify.
      }
    }
    await this.onChange(parsed);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.signal.removeEventListener('abort', this.onAbort);
    this.controller.abort();
    await this.listener?.done;
  }
}
