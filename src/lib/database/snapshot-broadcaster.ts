import type { Pool } from 'pg';
import { connectPooledListener, listenWithReconnect, type ListenerConnection } from '@/lib/database/pg-listener';

export type SnapshotCallback<T> = (snapshot: T) => void;

export interface SnapshotBroadcasterDeps<T> {
  connect: () => Promise<ListenerConnection>;
  loadSnapshot: () => Promise<T>;
}

export interface SnapshotBroadcasterOptions<T> extends SnapshotBroadcasterDeps<T> {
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
  /** Each subscriber with the sequence of the newest load it was sent, or of the last load started before it subscribed. */
  private readonly subscribers = new Map<SnapshotCallback<T>, number>();
  private listening: AbortController | null = null;
  private loadSeq = 0;

  constructor(private readonly options: SnapshotBroadcasterOptions<T>) {}

  subscribe(callback: SnapshotCallback<T>): () => void {
    this.subscribers.set(callback, this.loadSeq);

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
    const deliverToAll = () => this.deliver(() => this.subscribers.keys());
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
  }

  /**
   * Loads run independently, so one that never settles (a half-open connection) blocks nothing.
   * A subscriber skips a load older than one it was sent or started before it subscribed, and every other target still gets it.
   */
  private deliver(targets: () => Iterable<SnapshotCallback<T>>): void {
    const seq = ++this.loadSeq;
    void this.options.loadSnapshot().then(
      (snapshot) => {
        for (const cb of [...targets()]) {
          const delivered = this.subscribers.get(cb);
          if (delivered === undefined || seq <= delivered) continue;
          this.subscribers.set(cb, seq);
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
