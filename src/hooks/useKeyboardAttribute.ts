import { useEffect } from 'react';

/** Smaller changes come from the browser's address bar, which slides in and out. */
const SMALLEST_KEYBOARD = 120;

const isTextField = (element: Element | null) => element instanceof HTMLElement && element.matches('input, textarea, [contenteditable="true"], .native-edit-context');

/**
 * Sets `data-keyboard-open` on the document while an on-screen keyboard covers part of the page, for the `typing:` variant.
 * Browsers don't report the keyboard, so this takes a text field with the focus in a window that got much lower.
 */
export function useKeyboardAttribute() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !window.matchMedia('(pointer: coarse)').matches) return;
    let { width, height: fullHeight } = viewport;
    const update = () => {
      if (viewport.width !== width) ({ width, height: fullHeight } = viewport);
      fullHeight = Math.max(fullHeight, viewport.height);
      const root = document.documentElement;
      // A tap on a button takes the focus from the text field. The page must not move until the keyboard has closed, or the tap misses the button.
      const typing = root.hasAttribute('data-keyboard-open') || isTextField(document.activeElement);
      root.toggleAttribute('data-keyboard-open', typing && fullHeight - viewport.height > SMALLEST_KEYBOARD);
    };
    const listeners = new AbortController();
    const { signal } = listeners;
    viewport.addEventListener('resize', update, { signal });
    document.addEventListener('focusin', update, { signal });
    return () => {
      listeners.abort();
      document.documentElement.removeAttribute('data-keyboard-open');
    };
  }, []);
}
