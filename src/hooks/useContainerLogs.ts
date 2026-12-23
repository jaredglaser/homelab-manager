import { useEffect, useState, useRef } from 'react';
import type { Terminal } from '@xterm/xterm';
import { subscribeToContainerLogs, type LogStreamSubscriber } from '@/lib/docker/log-stream-registry';

// Written with the lines that follow, because terminal.clear() acts before the writes that are still queued.
const CLEAR_TERMINAL = '\x1b[H\x1b[2J\x1b[3J';

interface UseContainerLogsOptions {
  containerId: string;
  host: string;
  terminal: Terminal | null;
  enabled?: boolean;
}

interface UseContainerLogsResult {
  isConnected: boolean;
  error: Error | null;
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
}: UseContainerLogsOptions): UseContainerLogsResult {
  const [isConnected, setIsConnected] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const terminalRef = useRef(terminal);
  terminalRef.current = terminal;

  const writeBufferRef = useRef<string[]>([]);
  const rafIdRef = useRef(0);
  const hasOutputRef = useRef(false);

  useEffect(() => {
    if (!enabled || !terminal) return;

    let mounted = true;
    // The same terminal still holds the lines from before a pause, and the registry replays them.
    let clearFirst = hasOutputRef.current;

    const scheduleFlush = () => {
      if (rafIdRef.current !== 0) return;
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = 0;
        const buf = writeBufferRef.current;
        if (!terminalRef.current || (buf.length === 0 && !clearFirst)) return;
        const lines = buf.map((line) => line + '\n').join('');
        terminalRef.current.write(clearFirst ? CLEAR_TERMINAL + lines : lines);
        hasOutputRef.current = buf.length > 0;
        clearFirst = false;
        buf.length = 0;
      });
    };

    const subscriber: LogStreamSubscriber = {
      onLine: (line) => {
        if (!mounted) return;
        writeBufferRef.current.push(line.text);
        scheduleFlush();
      },
      onConnect: () => {
        if (!mounted) return;
        setIsConnected(true);
        setError(null);
      },
      onDisconnect: () => {
        if (!mounted) return;
        setIsConnected(false);
      },
      onError: (err) => {
        if (!mounted) return;
        setError(err);
      },
      onClear: () => {
        if (!mounted) return;
        writeBufferRef.current.length = 0;
        if (!hasOutputRef.current) return;
        clearFirst = true;
        scheduleFlush();
      },
    };

    const unsubscribe = subscribeToContainerLogs({ host, containerId, subscriber });

    return () => {
      mounted = false;
      setIsConnected(false);
      setError(null);
      if (rafIdRef.current !== 0) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = 0;
      }
      writeBufferRef.current.length = 0;
      unsubscribe();
    };
  }, [containerId, host, terminal, enabled]);

  return { isConnected, error };
}
