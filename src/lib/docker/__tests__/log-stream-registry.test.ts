import { describe, it, expect, beforeEach } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import { FakeMuxConnection } from '@/lib/test/fake-mux';

const fakeMux = new FakeMuxConnection();
mockModule<typeof import('@/lib/mux/mux-connection')>('@/lib/mux/mux-connection', (real) => ({
  ...real,
  muxConnection: fakeMux,
}));

import { CONNECTION_LOST_MESSAGE, subscribeToContainerLogs, _resetLogStreams, type LogStreamSubscriber } from '@/lib/docker/log-stream-registry';

beforeEach(() => {
  _resetLogStreams();
  fakeMux.subscriptions.clear();
  fakeMux.resubscribed.length = 0;
  fakeMux.status = { connected: false, error: null };
});

function makeSubscriber(): LogStreamSubscriber & {
  lines: { text: string; stream: string }[];
  connects: number;
  disconnects: number;
  errors: Error[];
  clears: number;
} {
  const lines: { text: string; stream: string }[] = [];
  let connects = 0;
  let disconnects = 0;
  const errors: Error[] = [];
  let clears = 0;
  return {
    lines,
    get connects() { return connects; },
    get disconnects() { return disconnects; },
    errors,
    get clears() { return clears; },
    onLine: (line) => { lines.push(line); },
    onConnect: () => { connects++; },
    onDisconnect: () => { disconnects++; },
    onError: (err) => { errors.push(err); },
    onClear: () => { clears++; },
  };
}

describe('log-stream-registry', () => {
  it('subscribes one mux topic per host/container shared across subscribers', () => {
    const sub1 = makeSubscriber();
    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    expect(fakeMux.subscribedTopics()).toEqual(['logs:server/abc']);
    expect(fakeMux.subscriptionCount('logs:server/abc')).toBe(1);
  });

  it('subscribes separate topics for different containers', () => {
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: makeSubscriber() });
    subscribeToContainerLogs({ host: 'server', containerId: 'def', subscriber: makeSubscriber() });

    expect(fakeMux.subscribedTopics().sort()).toEqual(['logs:server/abc', 'logs:server/def']);
  });

  it('broadcasts new lines to all current subscribers', () => {
    const sub1 = makeSubscriber();
    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    fakeMux.emit('logs:server/abc', 'data', { lines: [{ text: 'hello', stream: 'stdout' }] });

    expect(sub1.lines).toEqual([{ text: 'hello', stream: 'stdout' }]);
    expect(sub2.lines).toEqual([{ text: 'hello', stream: 'stdout' }]);
  });

  it('accepts single-line data payloads', () => {
    const sub = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub });

    fakeMux.emit('logs:server/abc', 'data', { text: 'solo', stream: 'stderr' });

    expect(sub.lines).toEqual([{ text: 'solo', stream: 'stderr' }]);
  });

  it('replays the buffered backlog to a late-joining subscriber', () => {
    const sub1 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });

    fakeMux.emit('logs:server/abc', 'data', { lines: [{ text: 'one', stream: 'stdout' }, { text: 'two', stream: 'stdout' }] });

    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    expect(sub2.lines).toEqual([
      { text: 'one', stream: 'stdout' },
      { text: 'two', stream: 'stdout' },
    ]);
  });

  it('replays connected state to a late joiner', () => {
    const sub1 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });
    fakeMux.setStatus({ connected: true, error: null });

    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    expect(sub2.connects).toBe(1);
  });

  it('keeps the topic subscribed while at least one subscriber remains and drops it with the last', () => {
    const unsub1 = subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: makeSubscriber() });
    const unsub2 = subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: makeSubscriber() });

    unsub1();
    expect(fakeMux.subscriptionCount('logs:server/abc')).toBe(1);

    unsub2();
    expect(fakeMux.subscribedTopics()).toEqual([]);
  });

  it('does not deliver lines to a subscriber after it unsubscribes', () => {
    const sub1 = makeSubscriber();
    const sub2 = makeSubscriber();
    const unsub1 = subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    unsub1();
    fakeMux.emit('logs:server/abc', 'data', { lines: [{ text: 'late', stream: 'stdout' }] });

    expect(sub1.lines).toHaveLength(0);
    expect(sub2.lines).toEqual([{ text: 'late', stream: 'stdout' }]);
  });

  it('clears the buffer and notifies subscribers on backlog_start', () => {
    const sub = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub });

    fakeMux.emit('logs:server/abc', 'data', { lines: [{ text: 'old-line', stream: 'stdout' }] });
    fakeMux.emit('logs:server/abc', 'backlog_start', {});

    expect(sub.clears).toBe(1);
    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });
    expect(sub2.lines).toHaveLength(0);
  });

  it('reports a gone error frame as a log line and an onError', () => {
    const sub = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub });

    fakeMux.emit('logs:server/abc', 'error', {
      message: 'Log stream disconnected after multiple reconnect attempts.',
      gone: true,
    });

    expect(sub.errors.length).toBe(1);
    expect(sub.errors[0].message).toContain('multiple reconnect attempts');
    expect(sub.lines.length).toBe(1);
    expect(sub.lines[0].stream).toBe('stderr');
  });

  it('reports agent-emitted error frames as a log line without onError', () => {
    const sub = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub });

    fakeMux.emit('logs:server/abc', 'error', { message: 'Container not found', gone: false });

    expect(sub.lines.length).toBe(1);
    expect(sub.lines[0].text).toContain('Container not found');
    expect(sub.lines[0].stream).toBe('stderr');
    expect(sub.errors.length).toBe(0);
  });

  it('reports a disconnect on connection loss', () => {
    const sub = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub });
    fakeMux.setStatus({ connected: true, error: null });
    fakeMux.setStatus({ connected: false, error: null });

    expect(sub.disconnects).toBe(1);
  });

  it('opens a fresh topic after the previous one is fully unsubscribed', () => {
    const unsub1 = subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: makeSubscriber() });
    unsub1();

    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });
    fakeMux.emit('logs:server/abc', 'data', { lines: [{ text: 'fresh', stream: 'stdout' }] });

    expect(sub2.lines).toEqual([{ text: 'fresh', stream: 'stdout' }]);
  });

  describe('a stream the server has ended', () => {
    const TOPIC = 'logs:server/abc';
    const join = (subscriber: LogStreamSubscriber) => subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber });

    /** What a terminal shows: it starts empty after every clear. */
    function openViewer() {
      let shown: string[] = [];
      let clears = 0;
      let connects = 0;
      let error: Error | null = null;
      const close = join({
        onLine: (line) => { shown.push(line.text); },
        onClear: () => { shown = []; clears++; },
        onConnect: () => { error = null; connects++; },
        onDisconnect: () => {},
        onError: (err) => { error = err; },
      });
      return { shown: () => shown, clears: () => clears, connects: () => connects, error: () => error, close };
    }

    function endWith(message: string, gone = false): void {
      fakeMux.emit(TOPIC, 'error', { message, gone });
      fakeMux.emit(TOPIC, 'stream_end');
    }

    const notice = (message: string) => `\x1b[31m[Error] ${message}\x1b[0m`;

    beforeEach(() => {
      fakeMux.status = { connected: true, error: null };
    });

    it('starts once for the viewers that open, and the open viewer follows it with its lines kept', () => {
      const panel = openViewer();
      fakeMux.emit(TOPIC, 'data', { text: 'old line', stream: 'stdout' });
      endWith('refused');
      expect(fakeMux.resubscribed).toEqual([]);

      const modal = openViewer();
      const other = openViewer();

      expect(fakeMux.resubscribed).toEqual([TOPIC]);
      expect(fakeMux.subscriptionCount(TOPIC)).toBe(1);
      for (const viewer of [panel, modal, other]) expect(viewer.shown()).toEqual(['old line', notice('refused')]);
      expect(panel.clears()).toBe(0);

      fakeMux.emit(TOPIC, 'backlog_start');
      fakeMux.emit(TOPIC, 'data', { text: 'new line', stream: 'stdout' });
      for (const viewer of [panel, modal, other]) expect(viewer.shown()).toEqual(['new line']);
    });

    it('shows one refusal, not two, when it is refused again, and asks once per opening', () => {
      const panel = openViewer();
      endWith('refused');

      for (const opening of [1, 2]) {
        const modal = openViewer();
        endWith('refused');
        for (const viewer of [panel, modal]) expect(viewer.shown()).toEqual([notice('refused')]);
        modal.close();
        expect(fakeMux.resubscribed).toHaveLength(opening);
      }
    });

    it('takes the error off the open viewers when it starts over', () => {
      const panel = openViewer();
      endWith('Unknown host', true);
      expect(panel.error()).not.toBeNull();

      const modal = openViewer();

      expect(panel.error()).toBeNull();
      expect(modal.error()).toBeNull();
    });

    it('adds a refusal that differs from the last one below it', () => {
      const panel = openViewer();
      endWith('refused');
      openViewer();
      endWith('removed');

      expect(panel.shown()).toEqual([notice('refused'), notice('removed')]);
    });

    it('waits for the reconnect when it is opened while the socket is down, and shows no viewer as connected', () => {
      const panel = openViewer();
      endWith('refused');
      fakeMux.setStatus({ connected: false, error: null });
      const connects = panel.connects();

      openViewer();

      expect(panel.connects()).toBe(connects);
    });

    it('keeps the lines through a reconnect and does not ask again, since that subscribes every topic', () => {
      const panel = openViewer();
      fakeMux.emit(TOPIC, 'data', { text: 'old line', stream: 'stdout' });
      endWith('refused');
      fakeMux.setStatus({ connected: false, error: null });
      fakeMux.setStatus({ connected: false, error: null });
      fakeMux.setStatus({ connected: true, error: null });
      const late = openViewer();
      endWith('refused');

      expect(fakeMux.resubscribed).toEqual([]);
      expect(panel.clears()).toBe(0);
      for (const viewer of [panel, late]) {
        expect(viewer.shown()).toEqual(['old line', notice('refused'), notice(CONNECTION_LOST_MESSAGE), notice('refused')]);
      }
    });

    it('is not started over by a viewer that joins while it runs', () => {
      openViewer();
      // The end of the subscription before this one, still on its way when this one was made.
      fakeMux.emit(TOPIC, 'stream_end');
      fakeMux.emit(TOPIC, 'backlog_start');
      fakeMux.emit(TOPIC, 'error', { message: 'retrying', gone: false });
      const modal = openViewer();

      expect(modal.shown()).toEqual([notice('retrying')]);
      expect(fakeMux.resubscribed).toEqual([]);
    });
  });

  it('reports a subscribe rejection as an onError on every subscriber', () => {
    const sub1 = makeSubscriber();
    const sub2 = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub1 });
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: sub2 });

    fakeMux.emitSubscribeRejected('logs:server/abc', { code: 'topic_limit', message: 'Session topic limit (250) reached. Unsubscribe unused topics.' });

    expect(sub1.errors.map((e) => e.message)).toEqual(['Session topic limit (250) reached. Unsubscribe unused topics.']);
    expect(sub2.errors).toHaveLength(1);
  });

  it('replays a subscribe rejection to a late-joining subscriber', () => {
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: makeSubscriber() });
    fakeMux.emitSubscribeRejected('logs:server/abc', { code: 'topic_limit', message: 'Session topic limit (250) reached. Unsubscribe unused topics.' });

    const late = makeSubscriber();
    subscribeToContainerLogs({ host: 'server', containerId: 'abc', subscriber: late });

    expect(late.errors).toHaveLength(1);
    expect(late.errors[0].message).toContain('Session topic limit');
  });
});
