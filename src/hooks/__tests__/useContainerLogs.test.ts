import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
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
import { _resetLogStreams, subscribeToContainerLogs } from '@/lib/docker/log-stream-registry';

beforeEach(() => {
  _resetLogStreams();
  fakeMux.subscriptions.clear();
  fakeMux.status = { connected: false, error: null };
});

afterEach(() => {
  _resetLogStreams();
});

const mockTerminal = {
  write: mock(() => {}),
  dispose: mock(() => {}),
};

beforeEach(() => {
  mockTerminal.write.mockReset();
});

function mountLogs(overrides: Record<string, unknown> = {}) {
  return renderHook(() =>
    useContainerLogs({
      containerId: 'abc123',
      host: 'server',
      terminal: mockTerminal as unknown as Terminal,
      ...overrides,
    }),
  );
}

describe('useContainerLogs', () => {
  it('subscribes to the container logs mux topic on mount', () => {
    mountLogs();
    expect(fakeMux.subscribedTopics()).toEqual(['logs:server/abc123']);
  });

  it('sets isConnected on mux connect', () => {
    const { result } = mountLogs();
    expect(result.current.isConnected).toBe(false);

    act(() => { fakeMux.setStatus({ connected: true, error: null }); });
    expect(result.current.isConnected).toBe(true);
  });

  describe('with queued RAF', () => {
    const origRAF = globalThis.requestAnimationFrame;
    let rafQueue: FrameRequestCallback[] = [];

    beforeEach(() => {
      rafQueue = [];
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafQueue.push(cb);
        return rafQueue.length;
      }) as typeof requestAnimationFrame;
    });

    afterEach(() => {
      globalThis.requestAnimationFrame = origRAF;
    });

    const flushRAF = () => {
      const queue = rafQueue;
      rafQueue = [];
      for (const cb of queue) cb(0);
    };

    it('batches multiple lines into a single terminal write per frame', () => {
      mountLogs();

      // Batching across messages within a single frame is the optimization under test.
      act(() => {
        fakeMux.setStatus({ connected: true, error: null });
        fakeMux.emit('logs:server/abc123', 'data', { text: 'hello world', stream: 'stdout' });
        fakeMux.emit('logs:server/abc123', 'data', { text: 'error msg', stream: 'stderr' });
      });

      act(() => { flushRAF(); });

      expect(mockTerminal.write).toHaveBeenCalledTimes(1);
      expect(mockTerminal.write).toHaveBeenCalledWith('hello world\nerror msg\n');
    });
  });

  it('does not subscribe when enabled=false', () => {
    mountLogs({ enabled: false });
    expect(fakeMux.subscribedTopics()).toEqual([]);
  });

  it('does not subscribe when terminal is null', () => {
    mountLogs({ terminal: null });
    expect(fakeMux.subscribedTopics()).toEqual([]);
  });

  it('unsubscribes on unmount', () => {
    const { unmount } = mountLogs();
    expect(fakeMux.subscriptionCount('logs:server/abc123')).toBe(1);
    unmount();
    expect(fakeMux.subscriptionCount('logs:server/abc123')).toBe(0);
  });

  describe('error frames with immediate RAF', () => {
    const origRAF = globalThis.requestAnimationFrame;
    beforeEach(() => {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 0; }) as typeof requestAnimationFrame;
    });
    afterEach(() => {
      globalThis.requestAnimationFrame = origRAF;
    });

    it('handles agent error frames as terminal output', () => {
      mountLogs();

      act(() => {
        fakeMux.setStatus({ connected: true, error: null });
        fakeMux.emit('logs:server/abc123', 'error', { message: 'Container not found', gone: false });
      });

      // Flows through the per-frame write buffer, not writeln.
      expect(mockTerminal.write).toHaveBeenCalledWith(
        expect.stringContaining('Container not found'),
      );
    });

    it('shows a lost connection in the terminal and reports it', () => {
      const { result } = mountLogs();
      act(() => {
        fakeMux.setStatus({ connected: true, error: null });
        fakeMux.setStatus({ connected: false, error: null });
      });

      expect(mockTerminal.write).toHaveBeenCalledWith('\x1b[31m[Error] Connection lost\x1b[0m\n');
      expect(result.current.isConnected).toBe(false);
    });

    it('surfaces gone error frames as hook errors', () => {
      const { result } = mountLogs();

      act(() => {
        fakeMux.setStatus({ connected: true, error: null });
        fakeMux.emit('logs:server/abc123', 'error', {
          message: 'Log stream disconnected after multiple reconnect attempts.',
          gone: true,
        });
      });

      expect(result.current.error?.message).toContain('multiple reconnect attempts');
    });
  });

  describe('in a real terminal', () => {
    const origRAF = globalThis.requestAnimationFrame;
    let terminal: Terminal;
    beforeEach(() => {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 0; }) as typeof requestAnimationFrame;
      terminal = new Terminal({ convertEol: true, scrollback: 2000, rows: 5 });
    });
    afterEach(() => {
      globalThis.requestAnimationFrame = origRAF;
      terminal.dispose();
    });

    const TOPIC = 'logs:server/abc123';
    const emitLines = (prefix: string, count: number) =>
      act(() => { fakeMux.emit(TOPIC, 'data', { lines: Array.from({ length: count }, (_, i) => ({ text: `${prefix} ${i}`, stream: 'stdout' })) }); });

    async function shown(): Promise<string[]> {
      await new Promise<void>((resolve) => terminal.write('', resolve));
      const { active } = terminal.buffer;
      return Array.from({ length: active.length }, (_, i) => active.getLine(i)?.translateToString(true) ?? '').filter(Boolean);
    }

    it('clears the lines still queued for the terminal, and none that come after the clear', async () => {
      mountLogs({ terminal });
      emitLines('old', 20);
      act(() => { fakeMux.emit(TOPIC, 'backlog_start'); });
      emitLines('new', 3);

      expect(await shown()).toEqual(['new 0', 'new 1', 'new 2']);
    });

    it('clears the terminal for a backlog with no lines', async () => {
      mountLogs({ terminal });
      emitLines('old', 20);
      act(() => { fakeMux.emit(TOPIC, 'backlog_start'); });

      expect(await shown()).toEqual([]);
    });

    it('shows the lines once after a pause', async () => {
      const keepsStreamOpen = subscribeToContainerLogs({
        host: 'server',
        containerId: 'abc123',
        subscriber: { onLine: () => {}, onConnect: () => {}, onDisconnect: () => {}, onError: () => {}, onClear: () => {} },
      });
      const { rerender } = renderHook(
        ({ enabled }) => useContainerLogs({ containerId: 'abc123', host: 'server', terminal, enabled }),
        { initialProps: { enabled: true } },
      );
      emitLines('line', 2);
      rerender({ enabled: false });
      rerender({ enabled: true });

      expect(await shown()).toEqual(['line 0', 'line 1']);
      keepsStreamOpen();
    });

    // ContainerLogViewer sizes its columns on the first parsed write, which has to hold a line.
    it('writes nothing for the first backlog_start', () => {
      const write = spyOn(terminal, 'write');
      mountLogs({ terminal });
      act(() => { fakeMux.emit(TOPIC, 'backlog_start'); });

      expect(write).not.toHaveBeenCalled();
    });
  });

  it('surfaces a subscribe rejection as the hook error state', () => {
    const { result } = mountLogs();

    act(() => {
      fakeMux.emitSubscribeRejected('logs:server/abc123', {
        code: 'topic_limit',
        message: 'Session topic limit (250) reached. Unsubscribe unused topics.',
      });
    });

    expect(result.current.error?.message).toContain('Session topic limit');
  });
});
