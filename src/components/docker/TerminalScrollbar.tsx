import { useEffect, useState } from 'react';
import type { Terminal as TerminalType } from '@xterm/xterm';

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

/**
 * A scrollbar that stays at the right edge of the view.
 * With word wrap off, xterm's own scrollbar is inside the area that scrolls sideways and would move into the text.
 * Hide that one with the class `xterm-own-scrollbar-hidden`, and put this one next to the element that scrolls.
 */
export function TerminalScrollbar({ terminal }: { terminal: TerminalType | null }) {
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
      data-testid="terminal-scrollbar"
      className="absolute top-0 right-0 bottom-0 w-2 pointer-events-none"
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
