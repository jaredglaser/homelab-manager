import type { Pool } from 'pg';
import type { DatabaseClient } from '@/lib/clients/database-client';
import { listenWithReconnect, type ConnectListener, type ListenerConnection, type ListenerHandlers } from '@/lib/database/pg-listener';

const LOAD_RETRY_MS = 2_000;

export type SnapshotCallback<T> = (snapshot: T) => void;

export interface SnapshotBroadcasterDeps<T> {
  connect: ConnectListener;
  loadSnapshot: () => Promise<T>;
}

export interface SnapshotBroadcasterOptions<T> extends SnapshotBroadcasterDeps<T> {
  name: string;
  channels: readonly string[];
}

async function getServerClient(): Promise<DatabaseClient> {
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  return await databaseConnectionManager.getClient(loadDatabaseConfig());
}

export async function getServerPool(): Promise<Pool> {
  return (await getServerClient()).getPool();
}

export async function connectServerListener(handlers: ListenerHandlers): Promise<ListenerConnection> {
  return await (await getServerClient()).listen(handlers);
}

interface Subscription<T> {
  callback: SnapshotCallback<T>;
  /** Sequence of the newest load this subscription was sent. */
  delivered: number;
}

/**
 * Sends each subscriber the current snapshot when it subscribes, and every subscriber a fresh one on each
 * NOTIFY and after each (re)LISTEN. A load that fails is tried again until one works. Listens from the first subscribe until the last unsubscribe.
 */
export class SnapshotBroadcaster<T> {
  private readonly subscriptions = new Set<Subscription<T>>();
  private listening: AbortController | null = null;
  private loadSeq = 0;
  private loadFailing = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: SnapshotBroadcasterOptions<T>) {}

  subscribe(callback: SnapshotCallback<T>): () => void {
    const subscription: Subscription<T> = { callback, delivered: 0 };
    this.subscriptions.add(subscription);

    if (this.listening === null) {
      this.startListening();
    } else {
      this.deliver(() => [subscription]);
    }

    return () => {
      this.subscriptions.delete(subscription);
      if (this.subscriptions.size === 0) this.stopListening();
    };
  }

  stop(): Promise<void> {
    this.stopListening();
    this.subscriptions.clear();
    return Promise.resolve();
  }

  private startListening(): void {
    const controller = new AbortController();
    this.listening = controller;
    const deliverToAll = () => this.deliver(() => this.subscriptions);
    listenWithReconnect({
      name: this.options.name,
      channels: this.options.channels,
      connect: this.options.connect,
      onNotification: deliverToAll,
      onListening: deliverToAll,
      signal: controller.signal,
    });
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
    this.loadFailing = false;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private retryLoad(): void {
    if (this.listening === null) return;
    this.retryTimer ??= setTimeout(() => {
      this.retryTimer = null;
      this.deliver(() => this.subscriptions);
    }, LOAD_RETRY_MS);
  }

  /**
   * Loads run independently, so one that never settles (a half-open connection) blocks nothing.
   * A subscription skips a load older than one it was sent, and every other target still gets it.
   */
  private deliver(targets: () => Iterable<Subscription<T>>): void {
    const seq = ++this.loadSeq;
    void this.options.loadSnapshot().then(
      (snapshot) => {
        this.loadFailing = false;
        for (const subscription of [...targets()]) {
          if (!this.subscriptions.has(subscription) || seq < subscription.delivered) continue;
          subscription.delivered = seq;
          try {
            subscription.callback(snapshot);
          } catch (err) {
            console.error(`[${this.options.name}] Subscriber callback failed:`, err);
          }
        }
      },
      (err: unknown) => {
        if (!this.loadFailing) console.error(`[${this.options.name}] Failed to load snapshot, trying again:`, err);
        this.loadFailing = true;
        this.retryLoad();
      },
    );
  }
}
