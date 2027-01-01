import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { generateDockerInventorySnapshot } from '@/lib/mock/generators/docker';

const NAME = 'nginx-proxy';
const LONG_IMAGE = 'registry.example.com/photos/photo-library-machine-learning-worker-with-cuda:1';
const BUTTONS = ['Start container', 'Stop container', 'Restart container', 'Icon', 'Logs', 'Terminal', 'History'];

async function openDetails(page: Page) {
  await page.goto('/docker');
  await expect(page.getByText(NAME).first()).toBeVisible();
  const containers = generateDockerInventorySnapshot(new Date()).map((c) => (c.name === NAME ? { ...c, image: LONG_IMAGE } : c));
  await page.evaluate((payload) => {
    const { __mockMux } = window as unknown as { __mockMux: { emit: (topic: string, kind: string, payload: unknown) => void } };
    __mockMux.emit('inventory', 'data', payload);
  }, { type: 'init', containers });
  await page.getByText(NAME).first().tap();
  await expect(page.getByText(/photo-library/)).toBeVisible();
}

for (const width of [320, 360, 402, 430, 639, 640]) {
  test(`at ${width} px, every button of an opened container fits on the screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 874 });
    await openDetails(page);

    for (const name of BUTTONS) {
      await expect(page.getByRole('button', { name, exact: true }).first()).toBeInViewport({ ratio: 1 });
    }
    const image = (await page.getByText(/photo-library/).boundingBox())!;
    expect(image.x + image.width).toBeLessThanOrEqual(width);
  });
}

for (const width of [360, 402, 430]) {
  test(`at ${width} px, the Docker table does not scroll sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 874 });
    await openDetails(page);

    for (const group of ['CPU/Mem', 'Disk', 'Network']) {
      await page.getByRole('button', { name: group, exact: true }).tap();
      const widths = () => page.locator('.overflow-x-auto').first().evaluate((el) => [el.scrollWidth, el.clientWidth]);
      await expect.poll(widths, group).toEqual([width, width]);
    }
  });
}

test('at 360 px, the name of a restarting container is still there beside its state', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 874 });
  await page.goto('/docker');
  const name = page.locator('.group.grid').getByText('postgres', { exact: true });
  await expect.poll(async () => (await name.boundingBox())?.width).toBeGreaterThan(25);
});
