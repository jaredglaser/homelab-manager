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

function setup(enabled = true) {
  const page = document.createElement('div');
  const container = document.createElement('div');
  container.innerHTML = '<div class="cursor"></div>';
  const showsCursor = mock();
  container.querySelector('.cursor')!.scrollIntoView = showsCursor;
  const scrollBy = mock();
  page.scrollBy = scrollBy;
  let height = 600;
  Object.defineProperty(page, 'clientHeight', { get: () => height });
  const state = { focused: true, moveCursor: () => {} };
  const instance = {
    getContainerDomNode: () => container,
    hasTextFocus: () => state.focused,
    onDidChangeCursorPosition: (listener: () => void) => { state.moveCursor = listener; return { dispose: () => { state.moveCursor = () => {}; } }; },
    onDidLayoutChange: () => ({ dispose: () => {} }),
  } as unknown as Instance;
  const pageRef = { current: page };
  const { rerender } = renderHook((props: { enabled: boolean }) => { useEditorScrollsPage(instance, pageRef, props.enabled); }, { initialProps: { enabled } });
  return {
    state, showsCursor, scrollBy, rerender,
    swipe: (translationY: number) => { container.dispatchEvent(Object.assign(new Event('-monaco-gesturechange'), { translationY })); },
    resizePage: (to: number) => { height = to; onPageResize(); },
  };
}

describe('useEditorScrollsPage', () => {
  it('scrolls the page against the direction of the swipe', () => {
    const { swipe, scrollBy } = setup();
    swipe(-30);
    expect(scrollBy).toHaveBeenCalledWith(0, 30);
  });

  it('shows the cursor when it moves and when the keyboard opens, but not when the keyboard closes', () => {
    const { state, resizePage, showsCursor } = setup();
    state.moveCursor();
    expect(showsCursor).toHaveBeenCalledTimes(1);
    resizePage(300);
    expect(showsCursor).toHaveBeenCalledTimes(2);
    resizePage(600);
    expect(showsCursor).toHaveBeenCalledTimes(2);
  });

  it('leaves the page alone while the editor has no focus', () => {
    const { state, resizePage, showsCursor } = setup();
    state.focused = false;
    state.moveCursor();
    resizePage(300);
    expect(showsCursor).not.toHaveBeenCalled();
  });

  it('stops when the window is no longer a phone', () => {
    const { state, swipe, scrollBy, showsCursor, resizePage, rerender } = setup();
    rerender({ enabled: false });
    swipe(-30);
    state.moveCursor();
    resizePage(300);
    expect(scrollBy).not.toHaveBeenCalled();
    expect(showsCursor).not.toHaveBeenCalled();
  });
});
