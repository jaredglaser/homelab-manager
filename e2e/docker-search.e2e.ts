import type { Page } from '@playwright/test';
import { test, expect, showContainers } from './fixtures';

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

for (const [width, height] of [[390, 780], [320, 568]]) {
  test(`at ${width} px the box is an icon until it is used, and takes no row of its own`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openPage(page);
    const barHeight = () => page.getByText('running', { exact: true }).first().evaluate((el) => el.closest('.border-b')!.clientHeight);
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

test('on a phone held sideways the box sits beside the counts', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await openPage(page);
  await box(page).fill('plex');
  await expect(rows(page)).toHaveCount(2);
  const counts = (await page.getByText('running', { exact: true }).first().boundingBox())!;
  const search = (await box(page).boundingBox())!;
  expect(search.x).toBeGreaterThan(counts.x + counts.width);
  expect(Math.abs(search.y + search.height / 2 - counts.y - counts.height / 2)).toBeLessThan(4);
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true);
});
