import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { Terminal } from '@xterm/xterm';
import { useMediaQuery } from '@/hooks/useMediaQuery';

/** A flick keeps scrolling after the finger is gone, with a scroll event in each frame. This long without one means it has ended. */
export const SCROLL_END_DELAY_MS = 150;

interface TerminalTouchScrollProps {
  terminal: Terminal | null;
  /** The element that the terminal opens in. */
  children: ReactNode;
}

/**
 * Lets a swipe scroll an xterm terminal, which does not react to touch itself.
 *
 * The browser scrolls the outer element, which is as long as the whole buffer, so a swipe has the momentum of the device.
 * The terminal stays in view as a sticky child and shows the rows for that place.
 *
 * Writing `scrollTop` ends a swipe on iOS. New lines that arrive during a swipe therefore change `offset`,
 * the distance between `scrollTop` and the place in the buffer. `scrollTop` is corrected once the swipe has ended.
 *
 * When the keyboard makes the terminal lower, scroll anchoring would move `scrollTop` as a swipe does, away from the prompt.
 */
export function TerminalTouchScroll({ terminal, children }: TerminalTouchScrollProps) {
  const hasTouch = useMediaQuery('(any-pointer: coarse)');
  const scrollerRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const spacer = spacerRef.current;
    const root = terminal?.element;
    const screen = root?.querySelector('.xterm-screen');
    if (!hasTouch || !terminal || !scroller || !spacer || !root || !screen) return;

    let swiping = false;
    let fingers = 0;
    let offset = 0;
    /** The part of a row, in pixels, by which the view is above the terminal's first row. */
    let rest = 0;
    let knownRow = terminal.buffer.active.viewportY;
    let endTimer: ReturnType<typeof setTimeout> | undefined;

    const rowHeight = () => parseFloat(getComputedStyle(screen).height) / terminal.rows;

    const setRest = (pixels: number) => {
      rest = pixels;
      root.style.transform = pixels === 0 ? '' : `translateY(${pixels}px)`;
    };

    const followTerminal = () => {
      const height = rowHeight();
      if (!(height > 0)) return;
      const { viewportY, baseY } = terminal.buffer.active;
      if (swiping) offset -= (viewportY - knownRow) * height;
      else offset = 0;
      knownRow = viewportY;
      spacer.style.height = `${Math.max(0, baseY * height + offset)}px`;
      if (swiping) return;
      if (viewportY === baseY) setRest(0);
      scroller.scrollTop = viewportY * height - rest;
    };

    const followSwipe = () => {
      if (!swiping) return;
      scheduleEnd();
      followTerminal();
      const height = rowHeight();
      if (!(height > 0)) return;
      const { baseY } = terminal.buffer.active;
      const position = Math.min(Math.max(scroller.scrollTop - offset, 0), baseY * height);
      const row = Math.round(position / height);
      if (row !== knownRow) {
        // scrollToLine calls followTerminal, which must not take this move for one that new lines caused.
        knownRow = row;
        terminal.scrollToLine(row);
      }
      setRest(row * height - position);
    };

    const scheduleEnd = () => {
      clearTimeout(endTimer);
      if (fingers > 0) return;
      endTimer = setTimeout(() => {
        followTerminal();
        swiping = false;
        followTerminal();
      }, SCROLL_END_DELAY_MS);
    };

    const onTouchStart = (event: TouchEvent) => {
      followTerminal();
      if (!swiping) offset = scroller.scrollTop - (knownRow * rowHeight() - rest);
      swiping = true;
      fingers = event.touches.length;
      clearTimeout(endTimer);
    };

    const onTouchEnd = (event: TouchEvent) => {
      fingers = event.touches.length;
      scheduleEnd();
    };

    const passive = { passive: true };
    scroller.addEventListener('scroll', followSwipe, passive);
    scroller.addEventListener('touchstart', onTouchStart, passive);
    scroller.addEventListener('touchend', onTouchEnd, passive);
    scroller.addEventListener('touchcancel', onTouchEnd, passive);
    const scrollDisp = terminal.onScroll(followTerminal);
    const renderDisp = terminal.onRender(followTerminal);
    followTerminal();

    return () => {
      clearTimeout(endTimer);
      scroller.removeEventListener('scroll', followSwipe);
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchEnd);
      scrollDisp.dispose();
      renderDisp.dispose();
      setRest(0);
      spacer.style.height = '';
    };
  }, [terminal, hasTouch]);

  return (
    <div
      ref={scrollerRef}
      className={`absolute inset-0 ${hasTouch ? 'overflow-x-hidden overflow-y-auto overscroll-contain [overflow-anchor:none] [scrollbar-width:none]' : ''}`}
    >
      <div className="sticky top-0 h-full flex flex-col overflow-hidden">{children}</div>
      <div ref={spacerRef} />
    </div>
  );
}
