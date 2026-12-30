import { subscribeRafTicker } from '@/lib/utils/raf-ticker';

const RIPPLE_MS = 750;

/**
 * Lets `el` grow to twice its size while it fades, once. Returns a function that ends it early.
 * Not a CSS animation, because one of those per row keeps the browser drawing 60 frames a second.
 */
export function startPing(el: HTMLElement): (() => void) | undefined {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
  const startedAt = Date.now();
  const stop = subscribeRafTicker(() => {
    const age = Math.min(1, Math.max(0, (Date.now() - startedAt) / RIPPLE_MS));
    const progress = 1 - (1 - age) ** 3;
    el.style.opacity = String(1 - progress);
    el.style.transform = `scale(${1 + progress})`;
    // The shared clock keeps running, and keeps the browser drawing, while anything is subscribed to it.
    if (age === 1) stop();
  });
  return stop;
}
