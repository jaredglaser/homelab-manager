import { describe, it, expect, beforeEach } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import { FakeMuxConnection } from '@/lib/test/fake-mux';

const fakeMux = new FakeMuxConnection();
mockModule<typeof import('@/lib/mux/mux-connection')>('@/lib/mux/mux-connection', (real) => ({
  ...real,
  muxConnection: fakeMux,
}));

import { CONNECTION_LOST_MESSAGE, subscribeToContainerLogs, _resetLogStreams, type LogStreamState } from '@/lib/docker/log-stream-registry';

beforeEach(() => {
  _resetLogStreams();
  fakeMux.subscriptions.clear();
  fakeMux.resubscribed.length = 0;
  fakeMux.status = { connected: false, error: null };
});

const TOPIC = 'logs:server/abc';
const UNREADABLE = { message: 'The agent could not read these logs', gone: false };
const REMOVED = { message: 'Container not found', gone: true };
const REFUSED = { message: 'Reading the logs is refused', gone: false };

function openViewer(containerId = 'abc') {
  const viewer = { lines: [] as string[], clears: 0, state: { connected: false, message: null } as LogStreamState, history: [] as LogStreamState[] };
  const close = subscribeToContainerLogs({
    host: 'server',
    containerId,
    subscriber: {
      onLine: (line) => { viewer.lines.push(line.text); },
      onClear: () => { viewer.lines = []; viewer.clears++; },
      onState: (state) => { viewer.state = state; viewer.history.push(state); },
    },
  });
  return Object.assign(viewer, { close });
}

const emitLine = (text: string) => fakeMux.emit(TOPIC, 'data', { text, stream: 'stdout' });
const connect = () => fakeMux.setStatus({ connected: true, error: null });
const disconnect = () => fakeMux.setStatus({ connected: false, error: null });

function replay(...lines: string[]): void {
  fakeMux.emit(TOPIC, 'backlog_start');
  for (const line of lines) emitLine(line);
  fakeMux.emit(TOPIC, 'backlog_done');
}

function endWith(payload: { message: string; gone: boolean }): void {
  fakeMux.emit(TOPIC, 'error', payload);
  fakeMux.emit(TOPIC, 'stream_end');
}

describe('log-stream-registry', () => {
  it('shares one mux topic between the viewers of a container', () => {
    openViewer();
    openViewer();
    openViewer('def');

    expect(fakeMux.subscribedTopics().sort()).toEqual([TOPIC, 'logs:server/def']);
    expect(fakeMux.subscriptionCount(TOPIC)).toBe(1);
  });

  it('sends lines to every viewer, one or many to a frame', () => {
    const viewers = [openViewer(), openViewer()];
    emitLine('one');
    fakeMux.emit(TOPIC, 'data', { lines: [{ text: 'two', stream: 'stdout' }, { text: 'three', stream: 'stderr' }] });

    for (const viewer of viewers) expect(viewer.lines).toEqual(['one', 'two', 'three']);
  });

  it('gives a late viewer the lines, the connection and the message', () => {
    openViewer();
    connect();
    emitLine('one');
    fakeMux.emit(TOPIC, 'error', UNREADABLE);

    const late = openViewer();

    expect(late.lines).toEqual(['one']);
    expect(late.state).toEqual({ connected: true, message: UNREADABLE.message });
  });

  it('keeps the topic until the last viewer closes, then starts afresh', () => {
    const first = openViewer();
    const second = openViewer();
    first.close();
    emitLine('late');

    expect(first.lines).toEqual([]);
    expect(second.lines).toEqual(['late']);

    second.close();
    expect(fakeMux.subscribedTopics()).toEqual([]);
    expect(openViewer().lines).toEqual([]);
  });

  it('replaces the lines once the new backlog has something to show, even if that is no line', () => {
    const viewer = openViewer();
    replay('old');
    fakeMux.emit(TOPIC, 'backlog_start');
    expect(viewer.lines).toEqual(['old']);

    emitLine('new');
    expect(viewer.lines).toEqual(['new']);
    expect(openViewer().lines).toEqual(['new']);

    replay();
    expect(viewer.lines).toEqual([]);
  });

  describe('the message', () => {
    beforeEach(() => {
      fakeMux.status = { connected: true, error: null };
    });

    it.each([false, true])('comes from an error frame (gone: %p) and never becomes a line', (gone) => {
      const viewer = openViewer();
      emitLine('shown');
      fakeMux.emit(TOPIC, 'error', { ...UNREADABLE, gone });

      expect(viewer.state.message).toBe(UNREADABLE.message);
      expect(viewer.lines).toEqual(['shown']);
    });

    it('is replaced by the next one', () => {
      const viewer = openViewer();
      fakeMux.emit(TOPIC, 'error', UNREADABLE);
      disconnect();
      expect(viewer.state).toEqual({ connected: false, message: CONNECTION_LOST_MESSAGE });

      connect();
      fakeMux.emit(TOPIC, 'error', REFUSED);
      expect(viewer.state.message).toBe(REFUSED.message);
    });

    it.each([
      ['a backlog', () => replay('live')],
      ['an empty backlog', () => replay()],
      ['a new line', () => emitLine('live')],
    ])('goes away with %s', (_, goLive) => {
      const viewer = openViewer();
      disconnect();
      connect();
      expect(viewer.state.message).toBe(CONNECTION_LOST_MESSAGE);

      goLive();

      expect(viewer.state.message).toBeNull();
    });

    it('does not call a first connection that fails a lost one', () => {
      fakeMux.status = { connected: false, error: null };
      const viewer = openViewer();
      disconnect();

      expect(viewer.state.message).toBeNull();
    });

    it('reports a rejected subscription, to a late viewer too', () => {
      const viewer = openViewer();
      fakeMux.emitSubscribeRejected(TOPIC, { code: 'topic_limit', message: 'Too many live streams' });

      expect(viewer.state.message).toBe('Too many live streams');
      expect(openViewer().state.message).toBe('Too many live streams');
    });

    it('does not report each line as a change', () => {
      const viewer = openViewer();
      const before = viewer.history.length;
      emitLine('one');
      emitLine('two');

      expect(viewer.history).toHaveLength(before);
    });
  });

  describe('a stream the server has ended', () => {
    beforeEach(() => {
      fakeMux.status = { connected: true, error: null };
    });

    it('starts once for the viewers that open, and the open viewer follows it', () => {
      const panel = openViewer();
      emitLine('old');
      endWith(REFUSED);
      expect(fakeMux.resubscribed).toEqual([]);

      const viewers = [panel, openViewer(), openViewer()];

      expect(fakeMux.resubscribed).toEqual([TOPIC]);
      for (const viewer of viewers) {
        expect(viewer.lines).toEqual(['old']);
        expect(viewer.state.message).toBe(REFUSED.message);
      }

      replay('new');
      for (const viewer of viewers) {
        expect(viewer.lines).toEqual(['new']);
        expect(viewer.state.message).toBeNull();
      }
    });

    it('asks again once per opening when it is refused again', () => {
      openViewer();
      endWith(REFUSED);

      for (const opening of [1, 2]) {
        const modal = openViewer();
        endWith(REFUSED);
        modal.close();
        expect(fakeMux.resubscribed).toHaveLength(opening);
      }
    });

    it('keeps its message and its lines however often the connection drops', () => {
      const viewer = openViewer();
      emitLine('last words');
      endWith(REFUSED);
      const before = viewer.history.length;

      for (let drop = 0; drop < 3; drop++) {
        disconnect();
        connect();
        disconnect();
        connect();
        fakeMux.emitSubscribeRejected(TOPIC, { code: 'topic_limit', message: 'Too many live streams' });
        fakeMux.emit(TOPIC, 'backlog_start');
        fakeMux.emit(TOPIC, 'error', UNREADABLE);
        endWith(REMOVED);
      }

      expect(new Set(viewer.history.slice(before).map((state) => state.message))).toEqual(new Set([REFUSED.message]));
      expect(viewer.lines).toEqual(['last words']);
      expect(viewer.clears).toBe(0);
      expect(fakeMux.resubscribed).toEqual([]);
    });

    it.each([
      ['an outage', () => fakeMux.emit(TOPIC, 'error', UNREADABLE), UNREADABLE.message],
      ['a removed container', () => endWith(REMOVED), REMOVED.message],
    ])('replaces "Connection lost" with %s when it ended with no message', (_, answer, message) => {
      const viewer = openViewer();
      replay('last words');
      fakeMux.emit(TOPIC, 'stream_end');
      disconnect();
      expect(viewer.state.message).toBe(CONNECTION_LOST_MESSAGE);

      connect();
      answer();

      expect(viewer.state).toEqual({ connected: true, message });
    });

    it('starts again for a viewer that opens after it ended with no message, also when the status repeats', () => {
      openViewer();
      replay('last words');
      fakeMux.emit(TOPIC, 'stream_end');
      connect();
      openViewer();

      expect(fakeMux.resubscribed).toEqual([TOPIC]);
    });

    it('shows the new answer to a viewer that opened it while the connection was down', () => {
      const panel = openViewer();
      endWith(REFUSED);
      disconnect();
      openViewer();
      expect(panel.state).toEqual({ connected: false, message: REFUSED.message });

      connect();
      endWith(REMOVED);

      expect(panel.state.message).toBe(REMOVED.message);
    });

    it('shows the new answer when a viewer opens it again', () => {
      const panel = openViewer();
      endWith(REFUSED);
      openViewer();
      endWith(REMOVED);

      expect(panel.state.message).toBe(REMOVED.message);
    });

    it('runs again after a backlog', () => {
      const viewer = openViewer();
      endWith(REFUSED);
      replay('live');

      openViewer();
      expect(fakeMux.resubscribed).toEqual([]);
      disconnect();
      expect(viewer.state.message).toBe(CONNECTION_LOST_MESSAGE);
    });
  });
});
