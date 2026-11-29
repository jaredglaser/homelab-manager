import type { Pool } from 'pg';
import { connectPooledListener, listenWithReconnect, type ListenerConnection } from '@/lib/database/pg-listener';

export type SnapshotCallback<T> = (snapshot: T) => void;

export interface SnapshotBroadcasterDeps<T> {
  connect: () => Promise<ListenerConnection>;
  loadSnapshot: () => Promise<T>;
}

export interface SnapshotBroadcasterOptions<T> extends SnapshotBroadcasterDeps<T> {
  /** Log prefix. */
  name: string;
  channels: readonly string[];
}

export async function getServerPool(): Promise<Pool> {
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const client = await databaseConnectionManager.getClient(loadDatabaseConfig());
  return client.getPool();
}

export async function connectServerListener(): Promise<ListenerConnection> {
  return await connectPooledListener(await getServerPool());
}

/**
 * Sends each subscriber the current snapshot when it subscribes, and every subscriber a fresh one on each
 * NOTIFY and after each (re)LISTEN. Listens from the first subscribe until the last unsubscribe.
 */
export class SnapshotBroadcaster<T> {
  private readonly subscribers = new Set<SnapshotCallback<T>>();
  private listening: AbortController | null = null;
  private loadSeq = 0;
  private deliveredSeq = 0;

  constructor(private readonly options: SnapshotBroadcasterOptions<T>) {}

  subscribe(callback: SnapshotCallback<T>): () => void {
    this.subscribers.add(callback);

    if (this.listening === null) {
      this.startListening();
    } else {
      this.deliver(() => [callback]);
    }

    return () => {
      this.subscribers.delete(callback);
      if (this.subscribers.size === 0) this.stopListening();
    };
  }

  stop(): Promise<void> {
    this.stopListening();
    this.subscribers.clear();
    return Promise.resolve();
  }

  private startListening(): void {
    const controller = new AbortController();
    this.listening = controller;
    const deliverToAll = () => this.deliver(() => this.subscribers);
    void listenWithReconnect({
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
  }

  /**
   * Loads run independently, so one that never settles (a half-open connection) blocks nothing,
   * and a result older than the last one delivered is dropped.
   */
  private deliver(targets: () => Iterable<SnapshotCallback<T>>): void {
    const seq = ++this.loadSeq;
    void this.options.loadSnapshot().then(
      (snapshot) => {
        if (seq < this.deliveredSeq) return;
        this.deliveredSeq = seq;
        for (const cb of [...targets()]) {
          if (!this.subscribers.has(cb)) continue;
          try {
            cb(snapshot);
          } catch (err) {
            console.error(`[${this.options.name}] Subscriber callback failed:`, err);
          }
        }
      },
      (err: unknown) => {
        console.error(`[${this.options.name}] Failed to load snapshot:`, err);
      },
    );
  }
}
