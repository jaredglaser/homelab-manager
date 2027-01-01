import { useCallback, useSyncExternalStore } from 'react';
import { NAV_BREAKPOINT } from '@/lib/constants/breakpoints';

const NOOP_UNSUBSCRIBE = () => {};

/**
 * Subscribe to a CSS media query.
 *
 * Window-scoped, unlike DataTable's container-scoped ResizeObserver: use this
 * for chrome that reacts to the device (nav, dialogs, page layout) and the
 * ResizeObserver for anything that must also react to a narrow container.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
        return NOOP_UNSUBSCRIBE;
      }
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    [query],
  );

  const getSnapshot = useCallback(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(query).matches;
  }, [query]);

  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/** Matches the `mobile:` variant in App.css. */
export function useIsMobile(): boolean {
  return useMediaQuery('(width < 40rem) or (height < 30rem)');
}

/** Matches the `landscape-mobile:` variant in App.css. */
export function useIsLandscapeMobile(): boolean {
  return useMediaQuery('(width >= 35rem) and (height < 30rem)');
}

/**
 * True where the header's tab bar does not fit and collapses into the drawer: below
 * `NAV_BREAKPOINT`, and on a phone in landscape, where the notch takes up to 124 px of the width.
 */
export function useIsCompactNav(): boolean {
  return useMediaQuery(`(max-width: ${NAV_BREAKPOINT - 1}px), (width < 64rem) and (height < 30rem)`);
}

/**
 * True when the primary input is touch. Drives tap-to-open on menus that
 * otherwise open on hover, which a touch device can never satisfy.
 */
export function useIsTouch(): boolean {
  return useMediaQuery('(hover: none), (pointer: coarse)');
}
