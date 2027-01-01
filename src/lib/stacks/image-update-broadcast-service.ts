import { z } from 'zod';
import { listenWithReconnect, type ListenerConnection } from '@/lib/database/pg-listener';
import { connectServerListener, getServerPool } from '@/lib/database/snapshot-broadcaster';

const zImageUpdateChangedEvent = z.object({
  stack: z.string(),
  host: z.string(),
  image: z.string(),
});

export type ImageUpdateChangedEvent = z.infer<typeof zImageUpdateChangedEvent>;

export type ImageUpdateBroadcastEvent =
  | ({ type: 'updates_changed' } & ImageUpdateChangedEvent)
  /** The page or the server was away for a while, so verdicts may have changed without an updates_changed. */
  | { type: 'updates_missed' };

type ImageUpdateCallback = (event: ImageUpdateBroadcastEvent) => void;

const SERVICE_NAME = 'ImageUpdateBroadcastService';
const CHANNEL = 'image_update_change';

async function defaultNotify(channel: string, payloads: string[]): Promise<void> {
  const pool = await getServerPool();
  await pool.query('SELECT pg_notify($1, payload) FROM unnest($2::text[]) AS payload', [channel, payloads]);
}

export interface ImageUpdateBroadcastServiceDeps {
  connect?: () => Promise<ListenerConnection>;
  notify?: (channel: string, payloads: string[]) => Promise<void>;
}

/**
 * Sends changed update verdicts to every subscriber through Postgres NOTIFY. The production build puts server
 * functions and the `/api/mux` route in separate bundles, each with its own copy of this module, so a callback
 * list alone would never reach the pages. Each new subscriber, and after each (re)LISTEN every subscriber, gets
 * 'updates_missed', because NOTIFY does not repeat what was sent before.
 */
export class ImageUpdateBroadcastService {
  private readonly subscribers = new Set<ImageUpdateCallback>();
  private listening: AbortController | null = null;
  private readonly connect: () => Promise<ListenerConnection>;
  private readonly notify: (channel: string, payloads: string[]) => Promise<void>;

  constructor(deps: ImageUpdateBroadcastServiceDeps = {}) {
    this.connect = deps.connect ?? connectServerListener;
    this.notify = deps.notify ?? defaultNotify;
  }

  subscribe(callback: ImageUpdateCallback): () => void {
    this.subscribers.add(callback);
    if (this.listening === null) this.startListening();
    else this.send(callback, { type: 'updates_missed' });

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

  /** The verdicts are saved before this runs, so a failure is logged and does not fail the check. */
  async publish(events: ImageUpdateChangedEvent[]): Promise<void> {
    try {
      await this.notify(CHANNEL, events.map((event) => JSON.stringify(event)));
    } catch (err) {
      console.error(`[${SERVICE_NAME}] Failed to notify open pages:`, err);
    }
  }

  private startListening(): void {
    this.listening = new AbortController();
    listenWithReconnect({
      name: SERVICE_NAME,
      channels: [CHANNEL],
      connect: this.connect,
      onNotification: (_channel, payload) => this.deliver(payload),
      onListening: () => this.broadcast({ type: 'updates_missed' }),
      signal: this.listening.signal,
    });
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
  }

  private deliver(payload: string | undefined): void {
    let event: ImageUpdateChangedEvent;
    try {
      event = zImageUpdateChangedEvent.parse(JSON.parse(payload ?? ''));
    } catch (err) {
      console.error(`[${SERVICE_NAME}] Malformed ${CHANNEL} payload, skipping:`, payload, err);
      return;
    }
    this.broadcast({ type: 'updates_changed', ...event });
  }

  private broadcast(event: ImageUpdateBroadcastEvent): void {
    for (const callback of [...this.subscribers]) this.send(callback, event);
  }

  private send(callback: ImageUpdateCallback, event: ImageUpdateBroadcastEvent): void {
    try {
      callback(event);
    } catch (err) {
      console.error(`[${SERVICE_NAME}] Subscriber callback failed:`, err);
    }
  }
}

export const imageUpdateBroadcastService = new ImageUpdateBroadcastService();
