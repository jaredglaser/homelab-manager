import { memo, useEffect, useLayoutEffect, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { TerminalScrollbar } from '@/components/docker/TerminalScrollbar';
import { TerminalTouchScroll } from '@/components/docker/TerminalTouchScroll';
import { useXtermSetup } from '@/hooks/useXtermSetup';
import { useContainerLogs } from '@/hooks/useContainerLogs';
import { logViewerTracker } from '@/lib/docker/log-viewer-count';

interface ContainerLogViewerProps {
  containerId: string;
  host: string;
  wordWrap: boolean;
  /** The width at which lines wrap while word wrap is off. A wider log takes more memory. */
  maxCols?: number;
  /** Unsubscribe from the log stream while the modal exit animation runs. */
  paused?: boolean;
}

export default memo(function ContainerLogViewer({
  containerId,
  host,
  wordWrap,
  maxCols,
  paused = false,
}: ContainerLogViewerProps) {
  const { containerRef, terminal, error: setupError, setWordWrap, fitNow } = useXtermSetup({ disableStdin: true, convertEol: true }, maxCols);
  const [ready, setReady] = useState(false);

  useEffect(() => logViewerTracker.register(), []);

  // terminal is a dep so this re-runs once the xterm instance is ready
  useEffect(() => {
    setWordWrap(wordWrap);
  }, [terminal, wordWrap, setWordWrap]);

  const { connected, message: logsMessage } = useContainerLogs({
    containerId,
    host,
    terminal,
    enabled: !paused,
  });

  const message = setupError?.message ?? logsMessage;

  // Before the paint, so the row never cuts off the last lines.
  useLayoutEffect(fitNow, [message, fitNow]);

  // Mark ready once connected so xterm has painted its first content
  useEffect(() => {
    if (connected && terminal) setReady(true);
  }, [connected, terminal]);

  // Recalculate no-wrap width after the first write batch lands in the buffer.
  // At terminal-ready time the buffer is empty and cols falls back to NO_WRAP_COLS.
  // onWriteParsed fires once real data has been written, giving us the true max width.
  useEffect(() => {
    if (!terminal || wordWrap) return;
    const disposable = terminal.onWriteParsed(() => {
      disposable.dispose();
      setWordWrap(false);
    });
    return () => disposable.dispose();
  }, [terminal, wordWrap, setWordWrap]);

  const showSkeleton = !ready && message === null;

  return (
    <div className="relative rounded-sm bg-chart-bg! h-full min-h-0 flex flex-col overflow-hidden">
      <div className="relative flex-1 min-h-0">
        <TerminalTouchScroll terminal={terminal}>
          <div
            ref={containerRef}
            className={`xterm-own-scrollbar-hidden absolute inset-0 box-content p-2 transition-opacity duration-300 ${!wordWrap ? 'xterm-row-end-room overflow-x-auto overflow-y-hidden' : ''} ${showSkeleton ? 'opacity-0' : 'opacity-100'}`}
          />
        </TerminalTouchScroll>
        {!showSkeleton && <TerminalScrollbar terminal={terminal} />}
      </div>
      {showSkeleton && (
        <div className="absolute inset-0 top-10 px-3 pb-3 flex flex-col gap-1">
          {Array.from({ length: 14 }, (_, i) => (
            <Skeleton
              key={i}
              className="h-4 rounded bg-accent!"
              style={{ width: `${45 + ((i * 37) % 50)}%` }}
            />
          ))}
        </div>
      )}
      {message !== null && (
        <Alert variant="error" className="shrink-0 rounded-none px-3 py-2">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
    </div>
  );
});
