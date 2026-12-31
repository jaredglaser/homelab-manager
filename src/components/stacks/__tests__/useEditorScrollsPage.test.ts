import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { useEditorScrollsPage } from '../useEditorScrollsPage';

type Instance = NonNullable<Parameters<typeof useEditorScrollsPage>[0]>;

const originalResizeObserver = globalThis.ResizeObserver;
let onPageResize = () => {};
let frames: { mockRestore: () => void };

beforeEach(() => {
  globalThis.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) { onPageResize = () => { callback([], this); }; }
    observe() {}
    unobserve() {}
    disconnect() { onPageResize = () => {}; }
  };
  frames = spyOn(globalThis, 'requestAnimationFrame').mockImplementation((run) => { run(0); return 0; });
});

afterEach(() => {
  globalThis.ResizeObserver = originalResizeObserver;
  frames.mockRestore();
});

function setup({ enabled = true, scrolledBefore = 0, focused = false } = {}) {
  const page = document.createElement('div');
  const box = document.createElement('div');
  const container = document.createElement('div');
  container.innerHTML = '<div class="cursor"></div>';
  const showsCursor = mock();
  container.querySelector('.cursor')!.scrollIntoView = showsCursor;
  let height = 600;
  Object.defineProperty(page, 'clientHeight', { get: () => height });
  const state = { focused, contentHeight: 5000, moveCursor: () => {}, changeText: () => {}, scrollEditor: (scroll: { scrollTopChanged: boolean; scrollTop: number }) => { expect.unreachable(`nobody listens to ${scroll.scrollTop}`); } };
  const listen = () => ({ dispose: () => {} });
  const setPosition = mock();
  const setSelection = mock();
  const instance = {
    getContainerDomNode: () => container,
    hasTextFocus: () => state.focused,
    focus: () => { page.scrollTop = 0; },
    getTargetAtClientPoint: () => ({ position: { lineNumber: 7, column: 3 } }),
    getModel: () => ({ getWordAtPosition: () => ({ startColumn: 2, endColumn: 6 }) }),
    setPosition,
    setSelection,
    onDidChangeCursorPosition: (listener: () => void) => { state.moveCursor = listener; return { dispose: () => { state.moveCursor = () => {}; } }; },
    getContentHeight: () => state.contentHeight,
    onDidContentSizeChange: (listener: () => void) => { state.changeText = listener; return listen(); },
    onDidScrollChange: (listener: typeof state.scrollEditor) => { state.scrollEditor = listener; return listen(); },
    getScrollTop: () => scrolledBefore,
    setScrollTop: () => {},
    layout: () => {},
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    revealPosition: () => {},
  } as unknown as Instance;
  const pageRef = { current: page };
  const boxRef = { current: box };
  const { rerender } = renderHook((props: { enabled: boolean }) => { useEditorScrollsPage(instance, pageRef, boxRef, props.enabled); }, { initialProps: { enabled } });
  return {
    state, page, showsCursor,
    height: (part: 'text' | 'drawn') => box.style.getPropertyValue(`--${part}-height`),
    setPosition, setSelection, rerender,
    press: (pointerType: string, detail = 1) => {
      container.dispatchEvent(new PointerEvent('pointerdown', { pointerType }));
      const mousedown = new MouseEvent('mousedown', { detail, cancelable: true });
      container.dispatchEvent(mousedown);
      return mousedown;
    },
    resizePage: (to: number) => { height = to; onPageResize(); },
  };
}

describe('useEditorScrollsPage', () => {
  it('makes room for the whole text, but draws no more than the page shows', () => {
    const { state, height, resizePage } = setup();
    expect([height('text'), height('drawn')]).toEqual(['5000px', '600px']);
    state.contentHeight = 5019;
    state.changeText();
    expect(height('text')).toBe('5019px');
    resizePage(300);
    expect(height('drawn')).toBe('300px');
    state.contentHeight = 100;
    state.changeText();
    expect([height('text'), height('drawn')]).toEqual(['400px', '400px']);
  });

  it('scrolls the page when the editor scrolls by itself to show its cursor', () => {
    const { state, page } = setup();
    state.scrollEditor({ scrollTopChanged: true, scrollTop: 700 });
    expect(page.scrollTop).toBe(700);
  });

  it('shows the lines and the cursor the editor showed before the window became a phone', () => {
    const { page, showsCursor, rerender } = setup({ enabled: false, scrolledBefore: 700, focused: true });
    rerender({ enabled: true });
    expect(page.scrollTop).toBe(700);
    expect(showsCursor).toHaveBeenCalledTimes(1);
  });

  it('keeps the page where it is when a click focuses the editor', () => {
    const { page, press, setPosition } = setup();
    page.scrollTop = 500;
    expect(press('mouse').defaultPrevented).toBe(false);
    expect(page.scrollTop).toBe(500);
    expect(setPosition).not.toHaveBeenCalled();
  });

  it('puts the cursor on a tapped line, and selects the word on a double tap', () => {
    const { page, press, setPosition, setSelection } = setup();
    page.scrollTop = 500;
    expect(press('touch').defaultPrevented).toBe(true);
    expect(page.scrollTop).toBe(500);
    expect(setPosition).toHaveBeenCalledWith({ lineNumber: 7, column: 3 });
    expect(press('pen').defaultPrevented).toBe(true);
    press('touch', 2);
    expect(setSelection).toHaveBeenCalledWith({ startLineNumber: 7, startColumn: 2, endLineNumber: 7, endColumn: 6 });
  });

  it('shows the cursor when it moves and when the keyboard opens, but not when the keyboard closes', () => {
    const { state, resizePage, showsCursor } = setup();
    state.focused = true;
    state.moveCursor();
    expect(showsCursor).toHaveBeenCalledTimes(1);
    resizePage(300);
    expect(showsCursor).toHaveBeenCalledTimes(2);
    resizePage(600);
    expect(showsCursor).toHaveBeenCalledTimes(2);
  });

  it('leaves the page alone while the editor has no focus', () => {
    const { state, resizePage, showsCursor } = setup();
    state.moveCursor();
    resizePage(300);
    expect(showsCursor).not.toHaveBeenCalled();
  });

  it('stops when the window is no longer a phone', () => {
    const { state, press, setPosition, showsCursor, resizePage, rerender } = setup();
    state.focused = true;
    rerender({ enabled: false });
    press('touch');
    state.moveCursor();
    resizePage(300);
    expect(setPosition).not.toHaveBeenCalled();
    expect(showsCursor).not.toHaveBeenCalled();
  });
});
