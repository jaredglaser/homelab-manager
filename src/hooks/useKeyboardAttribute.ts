import { useEffect } from 'react';

/** Smaller changes come from the browser's address bar, which slides in and out. */
const SMALLEST_KEYBOARD = 120;

const isTextField = (element: Element | null) => element instanceof HTMLElement && element.matches('input, textarea, [contenteditable="true"], .native-edit-context');

/** The size of the visible part of the page, as it would be without zoom. */
const visibleSize = ({ width, height, scale }: VisualViewport) => ({ width: Math.round(width * scale), height: Math.round(height * scale) });

/**
 * While an on-screen keyboard covers part of the page, sets `data-keyboard-open` on the document for the `typing:` variant and `--app-height` for the app shell.
 * Browsers don't report the keyboard, so this takes a text field with the focus in a window that got much lower.
 */
export function useKeyboardAttribute() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !window.matchMedia('(pointer: coarse)').matches) return;
    const root = document.documentElement;
    let full = visibleSize(viewport);
    const reset = () => {
      root.removeAttribute('data-keyboard-open');
      root.style.removeProperty('--app-height');
    };
    const update = () => {
      const visible = visibleSize(viewport);
      if (visible.width !== full.width || visible.height > full.height) full = visible;
      // A tap on a button takes the focus from the text field. The page must not move until the keyboard has closed, or the tap misses the button.
      const typing = root.hasAttribute('data-keyboard-open') || isTextField(document.activeElement);
      if (!typing || full.height - visible.height <= SMALLEST_KEYBOARD) {
        reset();
        return;
      }
      root.setAttribute('data-keyboard-open', '');
      // Safari before iOS 27.3 lays the keyboard over the page and pushes the page up, instead of making the page lower.
      root.style.setProperty('--app-height', `${visible.height}px`);
      window.scrollTo(0, 0);
    };
    const listeners = new AbortController();
    const { signal } = listeners;
    viewport.addEventListener('resize', update, { signal });
    document.addEventListener('focusin', update, { signal });
    return () => {
      listeners.abort();
      reset();
    };
  }, []);
}
