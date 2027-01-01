import type { Locator, Page } from '@playwright/test';
import { test, expect, overrideServerFn, showContainers } from './fixtures';

const FIRST = '192.168.1.10';
const SECOND = '192.168.1.20';
const host = (page: Page, id: string) => page.locator(`[data-host-id="${id}"]`);
const box = (page: Page) => page.getByRole('searchbox', { name: 'Search containers' });
const rows = (page: Page) => page.locator('[data-row-variant]');

async function openPage(page: Page) {
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy')).toBeVisible();
}

test('the search finds containers in closed hosts, and clearing it closes them again', async ({ page }) => {
  await openPage(page);
  await host(page, SECOND).click();
  await expect(page.getByText('jellyfin')).toBeHidden();
  const before = await rows(page).count();

  await box(page).fill('JELLYFIN/');
  await expect(page.getByText('jellyfin')).toBeVisible();
  await expect(host(page, FIRST)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(2);

  await box(page).press('Escape');
  await expect(page.getByText('nginx-proxy')).toBeVisible();
  await expect(page.getByText('jellyfin')).toBeHidden();
  await expect(rows(page)).toHaveCount(before);
});

test('hosts closed during a search are open again after a reload, and the other way around', async ({ page }) => {
  await openPage(page);
  await host(page, SECOND).click();
  await box(page).fill('e');
  await expect(page.getByText('jellyfin')).toBeVisible();
  await host(page, FIRST).click();
  await expect(page.getByText('nginx-proxy')).toBeHidden();

  await page.reload();
  await expect(page.getByText('nginx-proxy')).toBeVisible();
  await expect(page.getByText('jellyfin')).toBeHidden();
});

test('a search starts at the top of the list, and finds containers that were not drawn', async ({ page }) => {
  await openPage(page);
  await showContainers(page, { [FIRST]: 12, [SECOND]: 212 });
  await expect(page.getByText('many-005').first()).toBeVisible();
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 4000);
  await expect(host(page, FIRST)).not.toBeInViewport();

  await box(page).fill('many-');
  await expect(host(page, FIRST)).toBeInViewport();
  await expect(page.getByText('many-211')).toHaveCount(0);
  await box(page).fill('many-211');
  await expect(page.getByText('many-211')).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
});

for (const text of ['zzz', 'nginx']) {
  test(`a host link ends the search "${text}", which hides the host, and scrolls to it`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 400 });
    await overrideServerFn(page, 'listManagedHostNames', [SECOND]);
    await openPage(page);
    await expect(host(page, SECOND)).not.toBeInViewport();
    await box(page).fill(text);
    await expect(host(page, SECOND)).toHaveCount(0);
    await page.getByRole('tab', { name: 'Docker' }).hover();
    await page.getByRole('menuitem', { name: SECOND }).click();
    await expect(host(page, SECOND)).toBeInViewport();
    await expect(box(page)).toHaveValue('');
  });
}

test('the same host link works again after it was used, and Back leaves the page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await overrideServerFn(page, 'listManagedHostNames', [SECOND]);
  await page.goto('/zfs');
  await page.getByRole('tab', { name: 'Docker' }).click();
  await page.mouse.move(600, 380);
  await expect(page.getByRole('menuitem')).toHaveCount(0);
  for (const text of ['', 'zzz']) {
    await box(page).fill(text);
    await page.getByRole('tab', { name: 'Docker' }).hover();
    await page.getByRole('menuitem', { name: SECOND }).click();
    await expect(host(page, SECOND)).toBeInViewport();
    await expect(box(page)).toHaveValue('');
  }
  await page.goBack();
  await expect(page).toHaveURL(/\/zfs$/);
});

test('on a phone, a row shows the dot of its state and leaves the word to screen readers and the opened row', async ({ page }) => {
  await openPageWithStates(page, [1, 1]);
  const row = rows(page).filter({ hasText: 'many-001' });
  const word = row.getByText('stopped');
  expect((await word.boundingBox())!.width).toBeGreaterThan(20);
  await page.setViewportSize({ width: 390, height: 780 });
  await expect(row.locator('[data-slot="state-dot"]')).toBeVisible();
  expect((await word.boundingBox())!.width).toBeLessThan(2);
  await row.click();
  await expect.poll(async () => Math.max(...await Promise.all((await page.getByText('stopped').all()).map(async (el) => (await el.boundingBox())?.width ?? 0)))).toBeGreaterThan(20);
});

/** An open page with this many running, stopped, restarting, paused and not started containers on the first host. */
async function openPageWithStates(page: Page, counts: number[]) {
  await openPage(page);
  const names = ['running', 'exited', 'restarting', 'paused', 'created'] as const;
  await showContainers(page, { [FIRST]: counts.reduce((a, b) => a + b, 0) }, (i) => {
    let end = 0;
    return names[counts.findIndex((count) => i < (end += count))];
  });
}

const searchIsBesideCounts = async (page: Page, counts: Locator) => {
  const bar = await box(page).evaluate((el) => el.closest('.border-b')!.clientHeight);
  const left = (await counts.boundingBox())!;
  const right = (await box(page).boundingBox())!;
  expect(bar).toBeLessThan(56);
  expect(left.x + left.width).toBeLessThanOrEqual(right.x);
  expect(right.x + right.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
};

test('the counts stay on one line beside the search at every width', async ({ page }) => {
  await openPageWithStates(page, [120, 110, 105, 101, 100]);
  for (const width of [320, 360, 390, 430, 568, 640, 700, 767]) {
    await page.setViewportSize({ width, height: 600 });
    const counts = page.getByRole('button', { name: /^120 running/ });
    await searchIsBesideCounts(page, counts);
    if (width >= 390) expect(await counts.evaluate((el) => el.scrollWidth <= el.clientWidth), `nothing is cut off at ${width} px`).toBe(true);
  }
  await openPageWithStates(page, [120, 110, 105, 101]);
  await page.setViewportSize({ width: 320, height: 600 });
  const counts = page.getByRole('button', { name: /^120 running/ });
  await searchIsBesideCounts(page, counts);
  expect(await counts.evaluate((el) => el.scrollWidth <= el.clientWidth), 'nothing is cut off at 320 px').toBe(true);
});

test('the counts with their labels stay on one line beside the search in a wider window', async ({ page }) => {
  await openPageWithStates(page, [120, 110, 105, 101, 100]);
  for (const width of [768, 844, 1024, 1440]) {
    await page.setViewportSize({ width, height: 600 });
    await searchIsBesideCounts(page, page.getByText('not started', { exact: true }));
  }
});

test('on a phone, a tap on the counts shows them with their labels', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await openPage(page);
  const counts = page.getByRole('button', { name: '7 running, 1 stopped, 1 restarting, 1 paused, 2 hosts' });
  await counts.tap();
  const popup = page.locator('[data-slot="popover-content"]');
  await expect(popup.getByRole('listitem')).toHaveText(['7running', '1stopped', '1restarting', '1paused', '2hosts']);
  await page.touchscreen.tap(200, 700);
  await expect(popup).toHaveCount(0);
  await context.close();
});

for (const [width, height] of [[390, 780], [320, 568]]) {
  test(`at ${width} px the box is an icon until it is used, and takes no row of its own`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openPage(page);
    const barHeight = () => box(page).evaluate((el) => el.closest('.border-b')!.clientHeight);
    const heightAtStart = await barHeight();
    expect((await box(page).boundingBox())!.width).toBeLessThan(40);

    await box(page).click();
    expect((await box(page).boundingBox())!.width).toBeGreaterThan(width - 40);
    await box(page).fill('plex');
    await expect(rows(page)).toHaveCount(2);
    await page.getByText('plex').first().click();
    expect((await box(page).boundingBox())!.width).toBeGreaterThan(width - 40);
    expect(await barHeight()).toBe(heightAtStart);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.getByRole('button', { name: 'Clear search' }).click();
    await expect(box(page)).toBeFocused();
    await box(page).blur();
    expect((await box(page).boundingBox())!.width).toBeLessThan(40);
  });
}
