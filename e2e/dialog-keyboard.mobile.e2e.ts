import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { openAddDockerHost, openSettingsAsAdmin, openVerifyStep } from './form-messages';
import { IPHONE, IPHONE_SIDEWAYS, KEYBOARD, KEYBOARD_SIDEWAYS, setKeyboard } from './phone-keyboard';

async function openFromHosts(page: Page, button: string): Promise<void> {
  await page.goto('/hosts');
  await page.getByRole('button', { name: button, exact: true }).tap();
}

const DIALOGS: Record<string, { open: (page: Page) => Promise<unknown>; fields: number }> = {
  'Create Stack': {
    open: async (page) => {
      await page.goto('/stacks');
      await page.getByRole('button', { name: 'New stack' }).tap();
    },
    fields: 1,
  },
  'Add Docker host, host name': { open: openAddDockerHost, fields: 1 },
  'Add Docker host, connection': { open: openVerifyStep, fields: 2 },
  'Edit host': { open: (page) => openFromHosts(page, 'Edit homeserver'), fields: 1 },
  'Add ZFS node': { open: (page) => openFromHosts(page, 'Add ZFS node'), fields: 4 },
  'Edit Proxmox cluster': { open: (page) => openFromHosts(page, 'Edit homelab'), fields: 4 },
  'Generate Git Token': {
    open: async (page) => {
      await openSettingsAsAdmin(page);
      await page.getByRole('button', { name: 'Generate Token' }).first().tap();
    },
    fields: 1,
  },
  'Select Icon': {
    open: async (page) => {
      await page.goto('/docker');
      await page.getByText('nginx-proxy').first().tap();
      await page.getByRole('button', { name: /icon/i }).first().tap();
    },
    fields: 1,
  },
};

/** Waits until the page has heard of the turn. A keyboard that opens before that reads as part of the turn, and the low window as the full one. */
async function turnSideways(page: Page): Promise<void> {
  const heard = await page.evaluateHandle((width) => {
    const turned = new Promise<void>((resolve) => {
      window.visualViewport?.addEventListener('resize', () => { if (window.visualViewport?.width === width) resolve(); });
    });
    return { turned };
  }, IPHONE_SIDEWAYS.width);
  await page.setViewportSize(IPHONE_SIDEWAYS);
  await heard.evaluate(({ turned }) => turned);
}

async function edges(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('the target is not on screen');
  return { top: box.y, bottom: box.y + box.height };
}

async function expectBetween(target: Locator, top: number, bottom: number): Promise<void> {
  await expect(async () => {
    const box = await edges(target);
    expect(box.top).toBeGreaterThanOrEqual(top);
    expect(box.bottom).toBeLessThanOrEqual(bottom);
  }).toPass({ timeout: 3000 });
}

for (const [name, { open, fields }] of Object.entries(DIALOGS)) {
  test(`${name}: an iPhone keyboard covers neither the field nor the buttons`, async ({ page }) => {
    await page.setViewportSize(IPHONE);
    await open(page);
    const dialog = page.getByRole('dialog');
    const inputs = dialog.locator('input:enabled:not([type="radio"], [aria-hidden="true"])');
    await expect(inputs).toHaveCount(fields);
    await expect.poll(() => dialog.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);
    const withoutKeyboard = await edges(dialog);
    const mainButton = dialog.locator('[data-slot="dialog-footer"] button').last();

    for (const input of await inputs.all()) {
      await input.focus();
      await setKeyboard(page, KEYBOARD);
      await expectBetween(dialog, 0, IPHONE.height - KEYBOARD);
      const { top } = await edges(dialog);
      await expectBetween(input, top, (await edges(mainButton)).top);
      await expectBetween(mainButton, top, IPHONE.height - KEYBOARD);
      // An iPhone zooms in on a field with smaller text.
      expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
      await setKeyboard(page, 0);
      await expect.poll(() => edges(dialog)).toEqual(withoutKeyboard);
    }

    await turnSideways(page);
    for (const input of await inputs.all()) {
      await input.focus();
      await setKeyboard(page, KEYBOARD_SIDEWAYS);
      await expectBetween(dialog, 0, IPHONE_SIDEWAYS.height - KEYBOARD_SIDEWAYS);
      await expectBetween(input, 0, IPHONE_SIDEWAYS.height - KEYBOARD_SIDEWAYS);
      await mainButton.scrollIntoViewIfNeeded();
      await expectBetween(mainButton, 0, IPHONE_SIDEWAYS.height - KEYBOARD_SIDEWAYS);
      await setKeyboard(page, 0);
    }
  });
}
