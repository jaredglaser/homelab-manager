import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import type { Terminal } from '@xterm/xterm';
import type * as MediaQuery from '@/hooks/useMediaQuery';
import { fireEvent, render } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';

let hasTouch = true;
mockModule<typeof MediaQuery>('@/hooks/useMediaQuery', (real) => ({ ...real, useMediaQuery: () => hasTouch }));

const { TerminalTouchScroll, SCROLL_END_DELAY_MS } = await import('../TerminalTouchScroll');

const ROW = 10;
const ROWS = 20;
const MAX_ROWS_ABOVE = 100;

function createTerminal() {
  const element = document.createElement('div');
  element.innerHTML = `<div class="xterm-screen" style="height: ${ROWS * ROW}px"></div>`;
  const buffer = { viewportY: 0, baseY: 0 };
  const listeners = new Set<() => void>();
  const listen = (listener: () => void) => {
    const entry = () => listener();
    listeners.add(entry);
    return { dispose: () => { listeners.delete(entry); } };
  };
  const changed = () => { for (const listener of listeners) listener(); };
  const scrollToLine = mock((row: number) => {
    buffer.viewportY = row;
    changed();
  });
  return {
    element,
    buffer,
    listeners,
    scrollToLine,
    terminal: { element, rows: ROWS, buffer: { active: buffer }, onScroll: listen, onRender: listen, scrollToLine } as unknown as Terminal,
    addLines(count: number) {
      const following = buffer.viewportY === buffer.baseY;
      const dropped = Math.max(0, buffer.baseY + count - MAX_ROWS_ABOVE);
      buffer.baseY += count - dropped;
      buffer.viewportY = following ? buffer.baseY : Math.max(0, buffer.viewportY - dropped);
      changed();
    },
  };
}

function setup() {
  const fake = createTerminal();
  document.body.append(fake.element);
  const view = render(<TerminalTouchScroll terminal={fake.terminal}><div /></TerminalTouchScroll>);
  const scroller = view.container.firstElementChild as HTMLElement;
  const spacer = scroller.lastElementChild as HTMLElement;
  return {
    ...fake,
    ...view,
    scroller,
    spacer,
    press: () => fireEvent.touchStart(scroller, { touches: [{ identifier: 0, target: scroller }] }),
    release: () => fireEvent.touchEnd(scroller, { touches: [] }),
    swipeBy: (pixels: number) => {
      scroller.scrollTop += pixels;
      fireEvent.scroll(scroller);
    },
    waitForEnd: () => jest.advanceTimersByTime(SCROLL_END_DELAY_MS + 10),
  };
}

beforeEach(() => {
  hasTouch = true;
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '';
});

describe('TerminalTouchScroll', () => {
  it('is as long as the buffer and stays at the newest line', () => {
    const { addLines, scroller, spacer } = setup();
    addLines(50);
    expect(spacer.style.height).toBe('500px');
    expect(scroller.scrollTop).toBe(500);
  });

  it('shows the rows for the place of a swipe, to the pixel', () => {
    const { addLines, buffer, element, press, swipeBy } = setup();
    addLines(50);
    press();
    swipeBy(-103);
    expect(buffer.viewportY).toBe(40);
    expect(element.style.transform).toBe('translateY(3px)');
    swipeBy(-4);
    expect(buffer.viewportY).toBe(39);
    expect(element.style.transform).toBe('translateY(-3px)');
  });

  it('leaves scrollTop alone while a swipe runs, also after the finger is gone', () => {
    const { addLines, buffer, press, release, scroller, swipeBy, waitForEnd } = setup();
    addLines(MAX_ROWS_ABOVE);
    press();
    swipeBy(-300);
    expect(buffer.viewportY).toBe(70);

    addLines(5);
    expect(scroller.scrollTop).toBe(700);
    expect(buffer.viewportY).toBe(65);
    release();
    swipeBy(-20);
    expect(scroller.scrollTop).toBe(680);
    expect(buffer.viewportY).toBe(63);

    waitForEnd();
    expect(scroller.scrollTop).toBe(630);
    expect(buffer.viewportY).toBe(63);
  });

  it('can swipe to the newest line although old lines were dropped during the swipe', () => {
    const { addLines, buffer, press, spacer, swipeBy } = setup();
    addLines(MAX_ROWS_ABOVE);
    press();
    swipeBy(-300);
    addLines(5);
    expect(spacer.style.height).toBe('1050px');
    swipeBy(350);
    expect(buffer.viewportY).toBe(buffer.baseY);
    addLines(5);
    expect(buffer.viewportY).toBe(buffer.baseY);
  });

  it('does not end a swipe while a finger rests on the screen', () => {
    const { addLines, buffer, press, scroller, swipeBy, waitForEnd } = setup();
    addLines(MAX_ROWS_ABOVE);
    press();
    swipeBy(-300);
    waitForEnd();
    addLines(5);
    expect(scroller.scrollTop).toBe(700);
    expect(buffer.viewportY).toBe(65);
  });

  it('ignores a scroll event without a finger, such as the one its own scrollTop causes', () => {
    const { addLines, buffer, scrollToLine, swipeBy } = setup();
    addLines(50);
    swipeBy(-100);
    expect(scrollToLine).not.toHaveBeenCalled();
    expect(buffer.viewportY).toBe(50);
  });

  it('does nothing on a device without touch, and stops when it goes away', () => {
    hasTouch = false;
    const { listeners, unmount } = setup();
    expect(listeners.size).toBe(0);
    unmount();

    hasTouch = true;
    const touch = setup();
    expect(touch.listeners.size).toBe(2);
    touch.unmount();
    expect(touch.listeners.size).toBe(0);
  });
});
