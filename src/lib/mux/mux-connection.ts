import { toast } from 'sonner';
import { apiUrl } from '@/lib/utils/api-url';
import { LiveStateTracker } from '@/lib/mux/live-state';
import { MAX_SUB_BATCH, MAX_UNSUB_BATCH, type MuxAckFrame, type MuxServerFrame, type MuxTopicFrame } from '@/lib/mux/protocol';
import { RECONNECT_BASE_BACKOFF_MS, RECONNECT_MAX_BACKOFF_MS, WS_CLOSE_UNAUTHORIZED } from '@/lib/mux/keepalive';

// Crossing this puts an error on the status, for the console. Pages leave a lost connection to LiveConnectionNotice.
const ERROR_AFTER_ATTEMPTS = 5;

export interface MuxSubscribeError {
  topic: string;
  code?: string;
  message: string;
}

export interface MuxTopicHandlers {
  onEvent: (frame: MuxTopicFrame) => void;
  onStatus?: (status: MuxStatus) => void;
  /** A toast already fires once per rejected ack. Use this only for per-view error state. */
  onSubscribeRejected?: (error: MuxSubscribeError) => void;
}

export interface MuxStatus {
  /** True once the server has answered on this socket. It accepts one before it checks the session, so an open socket proves nothing. */
  connected: boolean;
  error: Error | null;
}

export interface MuxConnectionDeps {
  createSocket: (url: string) => WebSocket;
}

function defaultCreateSocket(url: string): WebSocket {
  const wsScheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return new WebSocket(`${wsScheme}//${window.location.host}${url}`);
}

function rejectionMessage({ code, error }: { code?: string; error?: string }): string {
  if (code === 'topic_limit') return 'You have too many live streams open in this browser tab. Close some logs or panels, then try again.';
  if (error) return error;
  return 'A live stream could not start. Reload the page if this keeps happening.';
}

type TopicEntry = {
  handlers: Set<MuxTopicHandlers>;
};

/**
 * One WebSocket carrying every live topic with runtime subscribe/unsubscribe
 * commands. Topics are ref-counted; on reconnect the full active set is
 * re-subscribed so the server re-sends per-topic initial state.
 */
export class MuxConnection {
  readonly live = new LiveStateTracker(() => { this.dropSilentSocket(); });
  private readonly topics = new Map<string, TopicEntry>();
  private readonly pendingSubs = new Map<number, string[]>();
  private readonly statusListeners = new Set<(status: MuxStatus) => void>();
  private readonly sessionRefusedListeners = new Set<() => void>();
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private refCounter = 0;
  private disposed = false;
  private everConnected = false;
  private status: MuxStatus = { connected: false, error: null };

  constructor(
    private readonly path: string = apiUrl('/api/mux'),
    private readonly deps: MuxConnectionDeps = { createSocket: defaultCreateSocket },
  ) {}

  subscribe(topic: string, handlers: MuxTopicHandlers): () => void {
    let entry = this.topics.get(topic);
    const isFirst = !entry;
    if (!entry) {
      entry = { handlers: new Set() };
      this.topics.set(topic, entry);
    }
    entry.handlers.add(handlers);

    if (isFirst) {
      if (this.socket === null) {
        this.connect();
      } else if (this.socket.readyState === WebSocket.OPEN) {
        this.sendCommand('sub', [topic]);
      }
    }
    handlers.onStatus?.(this.status);

    return () => {
      const current = this.topics.get(topic);
      if (!current) return;
      current.handlers.delete(handlers);
      if (current.handlers.size === 0) {
        this.topics.delete(topic);
        if (this.socket?.readyState === WebSocket.OPEN) {
          this.sendCommand('unsub', [topic]);
        }
        if (this.topics.size === 0) this.teardownSocket();
      }
    };
  }

  resubscribe(topic: string): void {
    if (this.topics.has(topic)) this.sendCommand('sub', [topic]);
  }

  subscribeStatus(listener: (status: MuxStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  subscribeSessionRefused(listener: () => void): () => void {
    this.sessionRefusedListeners.add(listener);
    return () => {
      this.sessionRefusedListeners.delete(listener);
    };
  }

  private setStatus(next: MuxStatus): void {
    this.status = next;
    for (const listener of this.statusListeners) listener(next);
    for (const entry of this.topics.values()) {
      for (const handlers of entry.handlers) handlers.onStatus?.(next);
    }
  }

  private sendCommand(type: 'sub' | 'unsub', topics: string[]): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    // The server rejects frames over its per-frame batch limit, so bursts split here.
    const maxBatch = type === 'sub' ? MAX_SUB_BATCH : MAX_UNSUB_BATCH;
    for (let i = 0; i < topics.length; i += maxBatch) {
      const chunk = topics.slice(i, i + maxBatch);
      const ref = this.refCounter++;
      if (type === 'sub') this.pendingSubs.set(ref, chunk);
      this.socket.send(JSON.stringify({ type, ref, topics: chunk }));
    }
  }

  private handleSubscribeRejected(ack: MuxAckFrame & { code?: unknown }, topics: string[] | undefined): void {
    const code = typeof ack.code === 'string' ? ack.code : undefined;
    const message = rejectionMessage({ code, error: ack.error });
    console.error('[mux-connection] Subscription rejected:', ack.error ?? '(no detail)', `ref=${ack.ref}`);
    toast.error(message);
    for (const topic of topics ?? []) {
      const entry = this.topics.get(topic);
      if (!entry) continue;
      for (const handlers of entry.handlers) handlers.onSubscribeRejected?.({ topic, code, message });
    }
  }

  private connect(): void {
    if (this.disposed || this.socket !== null) return;
    this.live.setConnecting();
    const socket = this.deps.createSocket(this.path);
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.pendingSubs.clear();
      if (this.topics.size > 0) {
        this.sendCommand('sub', [...this.topics.keys()]);
      }
    };

    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let frame: MuxServerFrame;
      try {
        frame = JSON.parse(String(event.data)) as MuxServerFrame;
      } catch (err) {
        console.error('[mux-connection] Failed to parse frame:', err instanceof Error ? err.message : String(err));
        return;
      }
      if (!this.status.connected) {
        this.attempts = 0;
        this.everConnected = true;
        this.setStatus({ connected: true, error: null });
      }
      this.live.setLive();
      if (frame.type === 'event') {
        const entry = this.topics.get(frame.topic);
        if (!entry) return;
        for (const handlers of entry.handlers) handlers.onEvent(frame);
        return;
      }
      if (frame.type === 'ack') {
        const topics = this.pendingSubs.get(frame.ref);
        this.pendingSubs.delete(frame.ref);
        if (!frame.ok) this.handleSubscribeRejected(frame, topics);
      }
    };

    socket.onclose = (event) => {
      if (this.socket !== socket) return;
      this.handleClosed();
      if (event.code === WS_CLOSE_UNAUTHORIZED) {
        for (const listener of this.sessionRefusedListeners) listener();
      }
    };

    socket.onerror = () => {
      // onclose always follows onerror; backoff is scheduled there.
    };
  }

  private handleClosed(): void {
    this.socket = null;
    this.setStatus({ connected: false, error: null });
    this.live.setDown();
    this.scheduleReconnect();
  }

  private dropSilentSocket(): void {
    if (this.socket === null) return;
    console.error('[mux-connection] The server sent nothing for too long, reconnecting');
    // Its own close event can take minutes when nobody answers, so it is not waited for.
    this.releaseSocket(this.socket);
    this.handleClosed();
  }

  private releaseSocket(socket: WebSocket): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    try {
      socket.close();
    } catch {
      // already closed
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null || this.topics.size === 0) return;
    this.attempts++;
    if (this.attempts > ERROR_AFTER_ATTEMPTS) {
      this.setStatus({
        connected: false,
        error: new Error('Connection failed after multiple attempts'),
      });
    }
    const delay = Math.min(RECONNECT_BASE_BACKOFF_MS * 2 ** (this.attempts - 1), RECONNECT_MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    window.addEventListener('online', this.handleOnline);
  }

  private readonly handleVisibilityChange = (): void => {
    if (document.visibilityState !== 'visible') return;
    if (this.socket === null && this.reconnectTimer !== null) {
      this.clearReconnectTimer();
      this.attempts = 0;
      this.connect();
    }
  };

  private readonly handleOnline = (): void => {
    if (this.socket !== null) return;
    if (this.reconnectTimer !== null) {
      this.clearReconnectTimer();
      this.attempts = 0;
      this.connect();
    }
  };

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    window.removeEventListener('online', this.handleOnline);
  }

  private teardownSocket(): void {
    this.clearReconnectTimer();
    this.pendingSubs.clear();
    this.attempts = 0;
    if (this.socket) {
      const socket = this.socket;
      this.socket = null;
      this.releaseSocket(socket);
    }
    if (this.everConnected) {
      this.setStatus({ connected: false, error: null });
    }
    this.everConnected = false;
    this.live.setIdle();
  }

  /** Test-only: drop all topics and sockets and reset module state between tests. */
  _reset(): void {
    this.disposed = true;
    this.teardownSocket();
    this.topics.clear();
    this.statusListeners.clear();
    this.sessionRefusedListeners.clear();
    this.live.reset();
    this.disposed = false;
    this.status = { connected: false, error: null };
  }
}

export const muxConnection = new MuxConnection();
