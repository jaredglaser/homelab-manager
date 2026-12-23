import { useEffect, useState, useRef } from 'react';
import type { Terminal } from '@xterm/xterm';
import { subscribeToContainerLogs, type LogStreamState } from '@/lib/docker/log-stream-registry';

const CLEAR_TERMINAL = '\x1b[H\x1b[2J\x1b[3J';

interface UseContainerLogsOptions {
  containerId: string;
  host: string;
  terminal: Terminal | null;
  enabled?: boolean;
}

/**
 * Subscribe to a container's log stream and write its lines into an xterm.js Terminal.
 *
 * Backs onto a shared registry so multiple consumers (e.g. the row's recent-logs
 * panel and the modal viewing the same container) share one EventSource and one
 * backlog buffer. Late joiners get the buffer replayed into their own terminal.
 *
 * Per-terminal write batching: log lines accumulate in a ref-held buffer and
 * flush in a single `terminal.write()` per animation frame to avoid forcing a
 * paint for every incoming line.
 */
export function useContainerLogs({
  containerId,
  host,
  terminal,
  enabled = true,
}: UseContainerLogsOptions): LogStreamState {
  const [state, setState] = useState<LogStreamState>({ connected: false, message: null });
  const hasOutputRef = useRef(false);

  useEffect(() => {
    if (!enabled || !terminal) return;

    let pending: string[] = [];
    let frame = 0;
    let clearFirst = hasOutputRef.current;

    const scheduleFlush = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (pending.length === 0 && !clearFirst) return;
        const lines = pending.map((line) => line + '\n').join('');
        terminal.write(clearFirst ? CLEAR_TERMINAL + lines : lines);
        hasOutputRef.current = true;
        clearFirst = false;
        pending = [];
      });
    };

    const unsubscribe = subscribeToContainerLogs({
      host,
      containerId,
      subscriber: {
        onLine: (line) => {
          pending.push(line.text);
          scheduleFlush();
        },
        onClear: () => {
          pending = [];
          if (!hasOutputRef.current) return;
          clearFirst = true;
          scheduleFlush();
        },
        onState: setState,
      },
    });

    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [containerId, host, terminal, enabled]);

  return state;
}
