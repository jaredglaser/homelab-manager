import { test, expect } from './fixtures';

test('the app shell fills a desktop window exactly', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();

  const shell = page.locator('div:has(> [class*="page-content"])');
  expect((await shell.boundingBox())?.height).toBe(800);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(800);
});
