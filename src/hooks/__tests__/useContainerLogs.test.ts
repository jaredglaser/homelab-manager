import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { Terminal } from '@xterm/xterm';
import { renderHook, act } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';
import { FakeMuxConnection } from '@/lib/test/fake-mux';

const fakeMux = new FakeMuxConnection();
mockModule<typeof import('@/lib/mux/mux-connection')>('@/lib/mux/mux-connection', (real) => ({
  ...real,
  muxConnection: fakeMux,
}));

import { useContainerLogs } from '../useContainerLogs';
import { CONNECTION_LOST_MESSAGE, _resetLogStreams, subscribeToContainerLogs } from '@/lib/docker/log-stream-registry';

beforeEach(() => {
  _resetLogStreams();
  fakeMux.subscriptions.clear();
  fakeMux.status = { connected: false, error: null };
});

afterEach(() => {
  _resetLogStreams();
});

const TOPIC = 'logs:server/abc123';

const originalRAF = globalThis.requestAnimationFrame;
const originalCancelRAF = globalThis.cancelAnimationFrame;
let frames = new Map<number, FrameRequestCallback>();
let terminal: Terminal;

beforeEach(() => {
  frames = new Map();
  let nextId = 1;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(nextId, callback);
    return nextId++;
  };
  globalThis.cancelAnimationFrame = (id) => { frames.delete(id); };
  terminal = new Terminal({ convertEol: true, scrollback: 2000, rows: 5 });
});

afterEach(() => {
  globalThis.requestAnimationFrame = originalRAF;
  globalThis.cancelAnimationFrame = originalCancelRAF;
  terminal.dispose();
});

function paint(): void {
  const due = [...frames.values()];
  frames.clear();
  for (const callback of due) callback(0);
}

function mountLogs(initialProps: { enabled?: boolean; terminal?: Terminal | null } = {}) {
  return renderHook(
    (props) => useContainerLogs({ containerId: 'abc123', host: 'server', terminal, ...props }),
    { initialProps },
  );
}

function emit(kind: 'data' | 'backlog_start' | 'backlog_done' | 'error', payload: unknown = {}): void {
  act(() => { fakeMux.emit(TOPIC, kind, payload); });
}

function emitLines(prefix: string, count: number): void {
  for (let i = 0; i < count; i++) emit('data', { text: `${prefix} ${i}`, stream: 'stdout' });
}

async function shown(): Promise<string[]> {
  paint();
  await new Promise<void>((resolve) => terminal.write('', resolve));
  const { active } = terminal.buffer;
  const rows = Array.from({ length: active.length }, (_, i) => active.getLine(i)?.translateToString(true) ?? '');
  while (rows.at(-1) === '') rows.pop();
  return rows;
}

describe('useContainerLogs', () => {
  it('subscribes while mounted', () => {
    const { unmount } = mountLogs();
    expect(fakeMux.subscribedTopics()).toEqual([TOPIC]);
    unmount();
    expect(fakeMux.subscribedTopics()).toEqual([]);
  });

  it.each([{ enabled: false }, { terminal: null }])('does not subscribe with %p', (props) => {
    mountLogs(props);
    expect(fakeMux.subscribedTopics()).toEqual([]);
  });

  it('returns the connection and the message, and writes no message to the terminal', async () => {
    const { result } = mountLogs();
    expect(result.current).toEqual({ connected: false, message: null });

    act(() => { fakeMux.setStatus({ connected: true, error: null }); });
    emitLines('line', 1);
    emit('error', { message: 'Container not found', gone: true });
    expect(result.current).toEqual({ connected: true, message: 'Container not found' });

    act(() => { fakeMux.setStatus({ connected: false, error: null }); });
    expect(result.current).toEqual({ connected: false, message: CONNECTION_LOST_MESSAGE });
    expect(await shown()).toEqual(['line 0']);
  });

  it('batches the log frames that arrive before a paint into one terminal write', () => {
    const write = spyOn(terminal, 'write');
    mountLogs();
    emitLines('a', 2);
    emitLines('b', 1);
    paint();

    expect(write.mock.calls.map(([data]) => data)).toEqual(['a 0\na 1\nb 0\n']);
  });

  it('replaces the lines the terminal has not parsed yet, and none that come after', async () => {
    mountLogs();
    emitLines('old', 20);
    paint();
    emit('backlog_start');
    emitLines('new', 3);
    paint();
    emitLines('live', 1);

    expect(await shown()).toEqual(['new 0', 'new 1', 'new 2', 'live 0']);
  });

  it('drops the old lines that still wait for a frame', async () => {
    mountLogs();
    emitLines('old', 20);
    emit('backlog_start');
    emitLines('new', 1);

    expect(await shown()).toEqual(['new 0']);
  });

  it('keeps the old lines until the new backlog has something to show', async () => {
    mountLogs();
    emitLines('old', 2);
    paint();
    emit('backlog_start');
    expect(await shown()).toEqual(['old 0', 'old 1']);

    emit('backlog_done');
    expect(await shown()).toEqual([]);
  });

  it('shows the lines once after a pause', async () => {
    const keepsStreamOpen = subscribeToContainerLogs({
      host: 'server',
      containerId: 'abc123',
      subscriber: { onLine: () => {}, onClear: () => {}, onState: () => {} },
    });
    const { rerender } = mountLogs({ enabled: true });
    emitLines('line', 2);
    paint();
    emitLines('waiting', 1);
    rerender({ enabled: false });
    rerender({ enabled: true });

    expect(await shown()).toEqual(['line 0', 'line 1', 'waiting 0']);
    keepsStreamOpen();
  });

  it('writes nothing after the view is gone', () => {
    const write = spyOn(terminal, 'write');
    const { unmount } = mountLogs();
    emitLines('line', 1);
    unmount();
    paint();

    expect(write).not.toHaveBeenCalled();
  });

  // ContainerLogViewer sizes its columns on the first parsed write, which has to hold a line.
  it('writes nothing for a first backlog with no lines', () => {
    const write = spyOn(terminal, 'write');
    mountLogs();
    emit('backlog_start');
    emit('backlog_done');
    paint();

    expect(write).not.toHaveBeenCalled();
  });
});
