import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

const UNREACHED = 'Live data does not reach this page. If you use a reverse proxy, turn on WebSocket support for this app. Otherwise check that the server is running.';
const LOST = 'The live connection was lost, so what you see may be old. Trying to reconnect.';
const NO_NEW_DATA = 'No new data is arriving, so these numbers are old. Check on the Hosts page that your hosts are online. If they are, the worker has probably stopped. Run docker compose logs worker on the server to see why.';

interface MockWindow {
  __mockMuxDown?: boolean;
  __mockMuxTopicErrors?: string[];
  __mockMux: { close(): void };
}

async function openWithoutConnection(page: Page, path: string): Promise<void> {
  await page.clock.install();
  await page.addInitScript(() => { (window as unknown as MockWindow).__mockMuxDown = true; });
  await page.goto(path);
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
}

const STATS_PAGES = [
  { path: '/docker', topic: 'stats:docker', row: 'nginx-proxy' },
  { path: '/zfs', topic: 'stats:zfs', row: 'mirror-0' },
  { path: '/proxmox', topic: 'stats:proxmox', row: 'ubuntu-server' },
];

/** Waits for the numbers, because the clock below runs faster than the first requests are answered. */
async function openConnected(page: Page, path: string, row: string): Promise<void> {
  await page.clock.install();
  await page.goto(path);
  await expect(page.getByText(row).first()).toBeVisible();
}

/** Long enough for the page to call its numbers old. Jumping over most of it saves half a minute of rendered frames. */
async function runPastStaleLimit(page: Page): Promise<void> {
  await page.clock.runFor(12_000);
  await page.clock.fastForward(30_000);
  await page.clock.runFor(6_000);
}

async function setDown(page: Page, down: boolean): Promise<void> {
  await page.evaluate((value) => {
    const w = window as unknown as MockWindow;
    w.__mockMuxDown = value;
    if (value) w.__mockMux.close();
  }, down);
}

for (const path of ['/', '/docker', '/zfs', '/proxmox', '/stacks', '/hosts', '/settings']) {
  test(`${path} says that live data does not reach the page when the connection never worked`, async ({ page }) => {
    await openWithoutConnection(page, path);
    await page.clock.runFor(12_000);
    await expect(page.getByRole('alert').filter({ hasText: /live data|live connection/i })).toHaveText(UNREACHED);
    await expect(page.getByText(/Error connecting/)).toHaveCount(0);
  });
}

test('a connection that is back within 10 seconds shows nothing', async ({ page }) => {
  await openConnected(page, '/docker', 'nginx-proxy');
  await setDown(page, true);
  await page.clock.runFor(5_000);
  await setDown(page, false);
  await page.clock.runFor(20_000);
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await expect(page.getByText(LOST)).toHaveCount(0);
  await expect(page.getByText(UNREACHED)).toHaveCount(0);
});

for (const { path, row } of STATS_PAGES) {
  test(`${path} shows only the lost connection, and the line goes away by itself`, async ({ page }) => {
    await openConnected(page, path, row);
    await setDown(page, true);
    await runPastStaleLimit(page);
    await expect(page.getByRole('alert').filter({ hasText: LOST })).toHaveCount(1);
    await expect(page.getByText(/No new data is arriving/)).toHaveCount(0);
    await expect(page.getByText(/Error connecting/)).toHaveCount(0);

    await setDown(page, false);
    await page.clock.fastForward(16_000);
    await page.clock.runFor(2_000);
    await expect(page.getByText(LOST)).toHaveCount(0);
    await expect(page.getByText(/No new data is arriving/)).toHaveCount(0);
  });
}

for (const { path, topic, row } of STATS_PAGES.filter((stats) => stats.path !== '/proxmox')) {
  test(`${path} says that no new data arrives while the connection works`, async ({ page }) => {
    await page.addInitScript((failing) => { (window as unknown as MockWindow).__mockMuxTopicErrors = [failing]; }, topic);
    await openConnected(page, path, row);
    await runPastStaleLimit(page);
    await expect(page.getByRole('alert')).toHaveText([NO_NEW_DATA]);
    await expect(page.getByRole('button', { name: 'Copy docker compose logs worker' })).toBeVisible();
  });
}
