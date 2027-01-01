import { memo, useEffect, useLayoutEffect, useState } from 'react';
import type { Terminal as TerminalType } from '@xterm/xterm';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { TerminalTouchScroll } from '@/components/docker/TerminalTouchScroll';
import { useXtermSetup } from '@/hooks/useXtermSetup';
import { useContainerLogs } from '@/hooks/useContainerLogs';
import { logViewerTracker } from '@/lib/docker/log-viewer-count';

interface ContainerLogViewerProps {
  containerId: string;
  host: string;
  wordWrap: boolean;
  /** Unsubscribe from the log stream while the modal exit animation runs. */
  paused?: boolean;
}

const MIN_THUMB_HEIGHT = 24;

interface ThumbState {
  top: number;
  height: number;
  trackHeight: number;
}

function computeThumbFromTerminal(terminal: TerminalType, trackHeight: number): ThumbState | null {
  const totalLines = terminal.buffer.active.length;
  const visibleLines = terminal.rows;
  if (totalLines <= visibleLines || trackHeight <= 0) return null;
  const ratio = visibleLines / totalLines;
  const height = Math.max(trackHeight * ratio, MIN_THUMB_HEIGHT);
  const maxThumbTop = trackHeight - height;
  const maxScroll = totalLines - visibleLines;
  const viewportY = terminal.buffer.active.viewportY;
  const top = maxScroll > 0 ? (viewportY / maxScroll) * maxThumbTop : 0;
  return { top, height, trackHeight };
}

function isSameThumb(a: ThumbState | null, b: ThumbState | null): boolean {
  return a?.top === b?.top && a?.height === b?.height && a?.trackHeight === b?.trackHeight;
}

// Overlay scrollbar pinned to the visible right edge of the log viewer.
// xterm.js v5's DOM renderer draws its own `.scrollbar.vertical` div inside
// `.xterm-scrollable-element`, which moves with horizontal scroll. We hide
// that one (App.css) and render this one as a sibling of the scroll
// container so it stays put. Scroll state is read from xterm's buffer API
// and written back via `scrollToLine`.
function CustomVerticalScrollbar({ terminal }: { terminal: TerminalType | null }) {
  const [thumb, setThumb] = useState<ThumbState | null>(null);

  useEffect(() => {
    const root = terminal?.element;
    if (!terminal || !root) return;

    let shown: ThumbState | null | undefined;
    // This runs for every log line. React keeps each setThumb call in memory until the next render,
    // even one that changes nothing, so only a thumb that differs may reach setThumb.
    const update = () => {
      const next = computeThumbFromTerminal(terminal, root.clientHeight);
      if (shown !== undefined && isSameThumb(shown, next)) return;
      shown = next;
      setThumb(next);
    };

    const scrollDisp = terminal.onScroll(update);
    const renderDisp = terminal.onRender(update);
    const resizeObserver = new ResizeObserver(update);
    resizeObserver.observe(root);
    update();

    return () => {
      scrollDisp.dispose();
      renderDisp.dispose();
      resizeObserver.disconnect();
    };
  }, [terminal]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!terminal || !thumb) return;
    e.preventDefault();
    const totalLines = terminal.buffer.active.length;
    const visibleLines = terminal.rows;
    const maxScroll = totalLines - visibleLines;
    if (maxScroll <= 0) return;
    const maxThumbTop = thumb.trackHeight - thumb.height;
    if (maxThumbTop <= 0) return;
    const linesPerPixel = maxScroll / maxThumbTop;
    const startY = e.clientY;
    const startScroll = terminal.buffer.active.viewportY;

    const onMove = (ev: PointerEvent) => {
      const targetLine = Math.round(startScroll + (ev.clientY - startY) * linesPerPixel);
      terminal.scrollToLine(Math.max(0, Math.min(maxScroll, targetLine)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return (
    <div
      data-testid="log-vertical-scrollbar"
      className="absolute top-0 right-0 bottom-0 w-2 z-10 pointer-events-none"
    >
      {thumb && (
        <div
          onPointerDown={handlePointerDown}
          className="absolute right-0 w-2 rounded-sm pointer-events-auto cursor-pointer touch-none any-pointer-coarse:before:absolute any-pointer-coarse:before:-inset-y-2 any-pointer-coarse:before:-left-4 any-pointer-coarse:before:right-0"
          style={{
            top: thumb.top,
            height: thumb.height,
            backgroundColor: 'color-mix(in srgb, var(--foreground) 35%, transparent)',
          }}
        />
      )}
    </div>
  );
}

export default memo(function ContainerLogViewer({
  containerId,
  host,
  wordWrap,
  paused = false,
}: ContainerLogViewerProps) {
  const { containerRef, terminal, error: setupError, setWordWrap, fitNow } = useXtermSetup({ disableStdin: true, convertEol: true });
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
            className={`xterm-log-viewer absolute inset-0 box-content p-2 transition-opacity duration-300 ${!wordWrap ? 'overflow-x-auto overflow-y-hidden' : ''} ${showSkeleton ? 'opacity-0' : 'opacity-100'}`}
          />
        </TerminalTouchScroll>
        {!showSkeleton && <CustomVerticalScrollbar terminal={terminal} />}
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
