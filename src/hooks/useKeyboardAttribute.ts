import { useEffect } from 'react';

/** Smaller changes come from the browser's address bar, which slides in and out. */
const SMALLEST_KEYBOARD = 120;

/** After a turn, the old width is about the new height. A lower page still has the keyboard open. */
const SHARE_ABOVE_KEYBOARD = 0.75;

/** `.native-edit-context` is the field that Monaco, the compose editor, takes its text from. It is a plain div. */
const isTextField = (element: Element | null) => element instanceof HTMLElement && element.matches('input, textarea, [contenteditable="true"], .native-edit-context');

/** Once the keyboard takes its space, the field being typed in can lie outside the part of a dialog that still shows. Shows its label and message too, where they fit. */
function showFieldInDialog(field: Element | null) {
  if (!isTextField(field) || !field?.closest('[data-slot="dialog-body"]')) return;
  field.closest('[data-slot="field"]')?.scrollIntoView({ block: 'nearest' });
  field.scrollIntoView({ block: 'nearest' });
}

/** The size of the visible part of the page, as it would be without zoom. */
const visibleSize = ({ width, height, scale }: VisualViewport) => ({ width: Math.round(width * scale), height: Math.round(height * scale) });

function watchKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport || !window.matchMedia('(pointer: coarse)').matches) return;
  const root = document.documentElement;
  const atStart = visibleSize(viewport);
  // The keyboard can be open already, such as when a button next to a text field opens a dialog. The page below an iPhone keyboard keeps its full height.
  let full = { ...atStart, height: Math.max(atStart.height, root.clientHeight) };
  const reset = () => {
    root.removeAttribute('data-keyboard-open');
    root.style.removeProperty('--app-height');
  };
  const update = () => {
    const visible = visibleSize(viewport);
    const turned = visible.width !== full.width;
    if (turned && root.hasAttribute('data-keyboard-open') && visible.height < full.width * SHARE_ABOVE_KEYBOARD) {
      // The full height after the turn is unknown until the keyboard closes. This guess is high enough to count as open, and low enough that closing it goes past.
      full = { width: visible.width, height: visible.height + 2 * SMALLEST_KEYBOARD };
    } else if (turned || visible.height > full.height) {
      full = visible;
    }
    // A tap on a button takes the focus from the text field. The page must not move until the keyboard has closed, or the tap misses the button.
    const typing = root.hasAttribute('data-keyboard-open') || isTextField(document.activeElement);
    if (!typing || full.height - visible.height <= SMALLEST_KEYBOARD) {
      reset();
      return;
    }
    root.setAttribute('data-keyboard-open', '');
    // Safari before iOS 27.3 lays the keyboard over the page and pushes the page up, instead of making the page lower.
    root.style.setProperty('--app-height', `${visible.height}px`);
    showFieldInDialog(document.activeElement);
    window.scrollTo(0, 0);
  };
  // Safari can also push the page up after the keyboard has opened. A page that is zoomed in must stay movable.
  const undoPush = () => {
    if (root.hasAttribute('data-keyboard-open') && viewport.scale <= 1) window.scrollTo(0, 0);
  };
  const listeners = new AbortController();
  const { signal } = listeners;
  viewport.addEventListener('resize', update, { signal });
  viewport.addEventListener('scroll', undoPush, { signal });
  document.addEventListener('focusin', update, { signal });
  update();
  return () => {
    listeners.abort();
    reset();
  };
}

/** One watch for the whole page. With one each, a dialog that closes would reset the page under it while the keyboard is still open. */
const shared: { users: number; stop: (() => void) | undefined } = { users: 0, stop: undefined };

/**
 * While an on-screen keyboard covers part of the page, sets `data-keyboard-open` on the document for the `keyboard-open:` variant and `--app-height` for what fills the screen, such as the app shell.
 * Browsers don't report the keyboard, so this takes a text field with the focus in a window that got much lower.
 */
export function useKeyboardAttribute() {
  useEffect(() => {
    shared.users += 1;
    if (shared.users === 1) shared.stop = watchKeyboard();
    return () => {
      shared.users -= 1;
      if (shared.users === 0) shared.stop?.();
    };
  }, []);
}
