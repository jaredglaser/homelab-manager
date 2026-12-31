import { expect, test } from '@playwright/test';
import { loginInNewContext, sessionToken } from './auth/session-contract';
import { clearStacksRepositoryId, ensureHost, expireSessionRow } from './auth/session-db';

const BASE = 'http://localhost:3201';

test.beforeEach(clearStacksRepositoryId);
test.afterEach(clearStacksRepositoryId);

test('unsaved stack changes survive a sign-in in the small window, and can be saved after it', async ({ browser }) => {
  await ensureHost('sign-in-window-host');
  const { context, page } = await loginInNewContext(browser, BASE);
  const stack = `window-${Date.now()}`;
  await page.goto(`${BASE}/stacks`);
  await page.getByRole('button', { name: /create stack|new stack/i }).first().click();
  await page.getByLabel('Stack Name').fill(stack);
  await page.getByRole('button', { name: /^create/i }).last().click();
  await page.goto(`${BASE}/stacks/${stack}`);

  const editor = page.locator('.monaco-editor .view-lines');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('services: { app: { image: "nginx:1.29" } }');
  await expireSessionRow(await sessionToken(page, 'session'));

  const dialog = page.getByRole('alertdialog', { name: 'Your sign-in has ended' });
  await expect(dialog).toBeVisible();
  const signIn = dialog.getByRole('link', { name: 'Sign in' });
  await expect(signIn).toBeFocused();
  const opened = context.waitForEvent('page');
  await signIn.click();
  const signInWindow = await opened;
  // Pocket ID still knows the user, so nothing has to be typed in the window.
  if (!signInWindow.isClosed()) await signInWindow.waitForEvent('close');

  await expect(dialog).toBeHidden();
  await expect(editor).toContainText('nginx:1.29');
  await page.getByRole('button', { name: 'Save & Commit' }).click();
  await expect(page.getByLabel('unsaved changes')).toHaveCount(0);
  await context.close();
});
