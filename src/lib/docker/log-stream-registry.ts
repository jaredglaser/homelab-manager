import { muxConnection, type MuxStatus, type MuxSubscribeError } from '@/lib/mux/mux-connection';
import { logsTopic, type MuxTopicFrame } from '@/lib/mux/protocol';

// Matches xterm scrollback: a late-joining subscriber sees what the terminal can display.
const BUFFER_MAX_LINES = 2_000;

export const CONNECTION_LOST_MESSAGE = 'Connection lost';

export interface LogLine {
  text: string;
  stream: string;
}

export interface LogStreamSubscriber {
  onLine: (line: LogLine) => void;
  onClear: () => void;
  onState: (state: LogStreamState) => void;
}

export interface LogStreamState {
  connected: boolean;
  message: string | null;
}

export interface SubscribeOptions {
  host: string;
  containerId: string;
  subscriber: LogStreamSubscriber;
}

/** A `final` end left a message that stays until the logs are shown or opened again. */
type StreamEnd = 'none' | 'silent' | 'final';

type LogPayload = { lines: LogLine[] } | LogLine;

class LogStream {
  private readonly subscribers = new Set<LogStreamSubscriber>();
  private buffer: LogLine[] = [];
  private state: LogStreamState = { connected: false, message: null };
  private end: StreamEnd = 'none';
  private replayPending = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly topic: string) {
    this.unsubscribe = muxConnection.subscribe(topic, {
      onEvent: (frame) => this.handleFrame(frame),
      onStatus: (status) => this.handleStatus(status),
      onSubscribeRejected: (error) => this.handleSubscribeRejected(error),
    });
  }

  subscribe(subscriber: LogStreamSubscriber): () => void {
    if (this.end !== 'none') {
      this.end = 'none';
      muxConnection.resubscribe(this.topic);
    }
    this.subscribers.add(subscriber);

    for (const line of this.buffer) subscriber.onLine(line);
    subscriber.onState(this.state);

    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  hasSubscribers(): boolean {
    return this.subscribers.size > 0;
  }

  dispose(): void {
    this.unsubscribe();
    this.subscribers.clear();
    this.buffer = [];
  }

  private handleFrame(frame: MuxTopicFrame): void {
    switch (frame.kind) {
      case 'backlog_start':
        this.replayPending = true;
        return;
      case 'stream_end':
        this.end = this.state.message === null ? 'silent' : 'final';
        return;
      case 'error':
        this.setState({ message: (frame.payload as { message?: string } | null)?.message ?? 'Log stream error' });
        return;
      case 'backlog_done':
        this.showLines([]);
        return;
      case 'data': {
        const data = frame.payload as LogPayload | null;
        if (data) this.showLines('lines' in data ? data.lines : [data]);
        return;
      }
      case 'dropped':
        return;
    }
  }

  private showLines(lines: LogLine[]): void {
    if (this.replayPending) {
      this.replayPending = false;
      this.buffer = [];
      for (const sub of this.subscribers) sub.onClear();
    }
    this.end = 'none';
    this.setState({ message: null });
    for (const line of lines) this.appendLine(line);
  }

  private handleStatus({ connected }: MuxStatus): void {
    const lost = this.state.connected && !connected;
    this.setState({ connected, ...(lost && { message: CONNECTION_LOST_MESSAGE }) });
  }

  private handleSubscribeRejected(error: MuxSubscribeError): void {
    this.setState({ message: error.message });
  }

  private setState(change: Partial<LogStreamState>): void {
    const next = { ...this.state, ...change };
    // Every reconnect asks for the logs again, and a removed container then answers with a vaguer message.
    if (this.end === 'final') next.message = this.state.message;
    if (next.connected === this.state.connected && next.message === this.state.message) return;
    this.state = next;
    for (const sub of this.subscribers) sub.onState(this.state);
  }

  private appendLine(line: LogLine): void {
    this.buffer.push(line);
    if (this.buffer.length > BUFFER_MAX_LINES) this.buffer.shift();
    for (const sub of this.subscribers) sub.onLine(line);
  }
}

const streams = new Map<string, LogStream>();

/** Subscribers sharing a (host, containerId) share one mux topic on the app-wide connection. */
export function subscribeToContainerLogs({ host, containerId, subscriber }: SubscribeOptions): () => void {
  const key = `${host}/${containerId}`;
  let stream = streams.get(key);
  if (!stream) {
    stream = new LogStream(logsTopic(host, containerId));
    streams.set(key, stream);
  }
  const unsubscribe = stream.subscribe(subscriber);

  return () => {
    unsubscribe();
    const s = streams.get(key);
    if (s && !s.hasSubscribers()) {
      s.dispose();
      streams.delete(key);
    }
  };
}

/** Test-only: dispose all active streams and reset module state between tests. */
export function _resetLogStreams(): void {
  for (const s of streams.values()) s.dispose();
  streams.clear();
}
