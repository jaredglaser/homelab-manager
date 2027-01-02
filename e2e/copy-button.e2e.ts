import type { Locator, Page } from '@playwright/test';
import { COPY_FAILED_MESSAGE } from '@/components/settings/CopyButton';
import { test, expect } from './fixtures';
import { openAddDockerHost, openSettingsAsAdmin } from './form-messages';

declare global {
  interface Window {
    __readClipboard: () => Promise<string>;
  }
}

// Same as an http://<lan-ip> page, which MSW cannot serve: no Clipboard API, only execCommand.
async function removeClipboardApi(page: Page) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    const { clipboard } = navigator;
    window.__readClipboard = () => clipboard.readText();
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
  });
}

async function refuseEveryCopy(page: Page) {
  await page.context().grantPermissions(['clipboard-read']);
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
    Object.defineProperty(document, 'execCommand', { value: () => false });
  });
}

async function openComposeStep(page: Page): Promise<Locator> {
  const dialog = await openAddDockerHost(page);
  await page.getByLabel('Host name').fill('dev-box');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByRole('button', { name: 'Copy docker-compose.yml' })).toBeVisible();
  return dialog;
}

const hint = (page: Page) => page.locator('[data-slot="tooltip-content"]');

// A real Ctrl+C, so this also covers that nothing in the dialog takes the highlight or the key press away.
async function copyByHand(page: Page): Promise<string> {
  await page.keyboard.press('ControlOrMeta+c');
  return await page.evaluate(() => navigator.clipboard.readText());
}

// Chromium leaves the line break at the very end out of a copied selection.
const withoutLastLineBreak = async (shown: Locator) => (await shown.textContent())!.replace(/\n$/, '');

async function expectFailureInView(page: Page) {
  await expect(hint(page)).toHaveText(COPY_FAILED_MESSAGE);
  await expect(hint(page)).toBeInViewport({ ratio: 1 });
}

test('without the Clipboard API, copies from inside an open dialog', async ({ page }) => {
  await removeClipboardApi(page);
  const dialog = await openComposeStep(page);
  const copy = dialog.getByRole('button', { name: 'Copy docker-compose.yml' });
  await copy.click();
  await expect(copy.locator('.lucide-check')).toBeVisible();
  expect(await page.evaluate(() => window.__readClipboard())).toBe(await dialog.locator('pre').textContent());
  await expect(copy).toBeFocused();
});

for (const [name, options, pressBeside] of [
  ['a computer', {}, (page: Page) => page.mouse.click(5, 5)],
  ['a phone', { hasTouch: true, viewport: { width: 390, height: 844 } }, (page: Page) => page.touchscreen.tap(5, 5)],
] as const) {
  test.describe(`on ${name}`, () => {
    test.use(options);

    test('a new git token stays shown until Done and can still be copied', async ({ page }) => {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      await openSettingsAsAdmin(page);
      await page.getByRole('button', { name: 'Generate Token' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Token label').fill('laptop');
      await dialog.getByRole('button', { name: 'Generate' }).click();
      const token = dialog.locator('p.font-mono');
      await expect(token).toBeVisible();

      await pressBeside(page);
      await page.keyboard.press('Escape');
      await dialog.getByRole('button', { name: 'Copy token' }).click();
      await expect(dialog.locator('.lucide-check')).toBeVisible();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await token.textContent());

      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toHaveCount(0);
    });
  });
}

test.describe('when the browser refuses to copy', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });

  for (const [name, press] of [
    ['a mouse', (button: Locator) => button.click()],
    ['the keyboard', (button: Locator) => button.press('Enter')],
    ['touch', (button: Locator) => button.tap()],
  ] as const) {
    test(`with ${name}, highlights the whole text and says so in full on a small phone, moving nothing`, async ({ page }) => {
      await refuseEveryCopy(page);
      const dialog = await openComposeStep(page);
      const copy = dialog.getByRole('button', { name: 'Copy docker-compose.yml' });
      const text = dialog.locator('pre');
      const before = [await copy.boundingBox(), await text.boundingBox()];

      await press(copy);
      await expectFailureInView(page);
      expect(await copyByHand(page)).toBe(await withoutLastLineBreak(text));
      await expectFailureInView(page);
      expect([await copy.boundingBox(), await text.boundingBox()]).toEqual(before);
      await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);

      await dialog.getByRole('heading', { name: 'Add Docker host' }).click();
      await expect(hint(page)).toHaveCount(0);
      await expect(dialog).toBeVisible();
    });
  }

  test('highlights the new git token', async ({ page }) => {
    await refuseEveryCopy(page);
    await openSettingsAsAdmin(page);
    await page.getByRole('button', { name: 'Generate Token' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Token label').fill('laptop');
    await dialog.getByRole('button', { name: 'Generate' }).click();
    await dialog.getByRole('button', { name: 'Copy token' }).click();
    await expectFailureInView(page);
    expect(await copyByHand(page)).toBe(await dialog.locator('p.font-mono').textContent());
  });

  test('highlights a command inside a sentence, moving nothing', async ({ page }) => {
    await refuseEveryCopy(page);
    await page.goto('/hosts');
    await page.getByRole('button', { name: 'Add ZFS node' }).click();
    await page.getByLabel('Name', { exact: true }).fill('pve1');
    await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
    await page.getByRole('button', { name: 'Next' }).click();
    await page.getByRole('button', { name: 'I ran it, connect' }).click();
    const sentence = page.getByRole('dialog').locator('p', { hasText: 'ssh-keygen' });
    const copy = sentence.getByRole('button', { name: /^Copy ssh-keygen/ });
    await copy.scrollIntoViewIfNeeded();
    const before = [await copy.boundingBox(), await sentence.boundingBox()];

    await copy.click();
    await expectFailureInView(page);
    expect(await copyByHand(page)).toBe(await sentence.locator('code').textContent());
    expect([await copy.boundingBox(), await sentence.boundingBox()]).toEqual(before);
  });
});
