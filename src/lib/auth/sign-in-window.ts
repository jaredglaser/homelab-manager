const SIGN_IN_WINDOW_PATH = '/sign-in-window';
const SIGN_IN_WINDOW_NAME = 'homelab-sign-in';
const MARK_KEY = 'homelab-sign-in-window';

/** Props of a link that opens the sign-in in a new tab. Browsers that block windows opened by a script still follow such a link. */
export const SIGN_IN_WINDOW_LINK = { href: SIGN_IN_WINDOW_PATH, target: SIGN_IN_WINDOW_NAME } as const;

/** Opens the sign-in in a small window, or brings the open one to the front. @returns false when the browser blocked it */
export function openSignInWindow(): boolean {
  const opened = window.open(SIGN_IN_WINDOW_PATH, SIGN_IN_WINDOW_NAME, 'popup,width=480,height=720');
  opened?.focus();
  return opened !== null;
}

/** Remembers that this window was opened only to sign in. sessionStorage belongs to one window and outlasts the visit to the sign-in provider. */
export function markSignInWindow(): void {
  try {
    sessionStorage.setItem(MARK_KEY, '1');
  } catch {
    // The browser blocks storage. The sign-in still works, but the window then shows the app instead of closing.
  }
}

export function isMarkedSignInWindow(): boolean {
  try {
    return sessionStorage.getItem(MARK_KEY) !== null;
  } catch {
    return false;
  }
}

export function clearSignInWindowMark(): void {
  try {
    sessionStorage.removeItem(MARK_KEY);
  } catch {
    // The browser blocks storage, so no mark was ever set.
  }
}
