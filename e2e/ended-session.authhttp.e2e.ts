import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginInNewContext, sessionToken } from './auth/session-contract';
import { setSessionEnd } from './auth/session-db';

const BASE = 'http://localhost:3201';
const SOON = { timeout: 2_000 };

/** Waits for live data, which proves that the WebSocket is open. Without the wait, one that connects only after the session ended would be refused and lead to /login too, and the test would pass although nothing was closed. */
async function openWithLiveData(page: Page): Promise<void> {
  const live = new Promise<void>((resolve) => {
    page.on('websocket', (ws) => {
      ws.on('framereceived', ({ payload }) => {
        if (typeof payload === 'string' && payload.includes('"type":"event"')) resolve();
      });
    });
  });
  await page.goto(`${BASE}/docker`);
  await live;
}

async function viewerWithOpenPage(browser: Browser) {
  const viewer = await loginInNewContext(browser, BASE, 'viewer');
  await openWithLiveData(viewer.page);
  return viewer;
}

test('signing out in one tab ends the other tab of that browser, and no other browser', async ({ browser }) => {
  const viewer = await viewerWithOpenPage(browser);
  const otherBrowser = await viewerWithOpenPage(browser);
  let otherClosed = false;
  otherBrowser.page.on('websocket', () => { otherClosed = true; });

  const signOutTab = await viewer.context.newPage();
  const signedOut = signOutTab.waitForResponse((r) => r.url().includes('/api/auth/logout'));
  await signOutTab.goto(`${BASE}/api/auth/logout`);
  await signedOut;
  await expect(viewer.page).toHaveURL(/\/login/, SOON);

  // A page whose connection was closed opens a new one within a second or goes to sign-in.
  await expect(otherBrowser.page.getByRole('button', { name: 'Account menu' })).toBeVisible();
  await otherBrowser.page.waitForTimeout(1_500);
  expect(otherClosed).toBe(false);
  expect(otherBrowser.page.url()).toBe(`${BASE}/docker`);
  await viewer.context.close();
  await otherBrowser.context.close();
});

test('revoking the sessions of a user ends their open page', async ({ browser }) => {
  const viewer = await viewerWithOpenPage(browser);
  const admin = await loginInNewContext(browser, BASE, 'admin');
  await admin.page.goto(`${BASE}/settings`);
  await admin.page.getByRole('button', { name: /^Revoke all sessions for .*viewer/i }).click();
  await expect(viewer.page).toHaveURL(/\/login/, SOON);
  await viewer.context.close();
  await admin.context.close();
});

test('an open page ends when its session reaches its end time', async ({ browser }) => {
  const viewer = await viewerWithOpenPage(browser);
  await setSessionEnd(await sessionToken(viewer.page, 'session'), 3);
  await viewer.page.waitForTimeout(1_500);
  expect(viewer.page.url()).toBe(`${BASE}/docker`);
  await expect(viewer.page).toHaveURL(/\/login/, { timeout: 3_500 });
  await viewer.context.close();
});

test('no page shows or logs an error on the way to sign-in', async ({ browser }) => {
  const viewer = await loginInNewContext(browser, BASE, 'viewer');
  await viewer.page.goto(`${BASE}/stacks`);
  await expect(viewer.page.getByRole('button', { name: 'New stack' })).toBeVisible();
  const errors: string[] = [];
  viewer.page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });

  await setSessionEnd(await sessionToken(viewer.page, 'session'), 1);
  await expect(viewer.page.getByRole('link', { name: 'Sign in' })).toBeVisible();

  for (const path of ['/docker', '/stacks', '/proxmox']) {
    await viewer.page.goto(`${BASE}${path}`);
    await expect(viewer.page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  }
  expect(errors).toEqual([]);
  await viewer.context.close();
});
