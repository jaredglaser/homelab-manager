import type { Page } from '@playwright/test';

export const IPHONE = { width: 402, height: 752 };
export const KEYBOARD = 330;
export const IPHONE_SIDEWAYS = { width: 874, height: 330 };
export const KEYBOARD_SIDEWAYS = 170;

/** Opens a keyboard of this height as on an iPhone, which lays it over the page and only makes `visualViewport` lower. Height 0 closes it. */
export async function setKeyboard(page: Page, keyboardHeight: number): Promise<void> {
  await page.evaluate((height) => {
    const viewport = window.visualViewport;
    if (!viewport) throw new Error('this browser has no visualViewport');
    Object.defineProperty(viewport, 'height', { configurable: true, get: () => window.innerHeight - height });
    viewport.dispatchEvent(new Event('resize'));
  }, keyboardHeight);
}
