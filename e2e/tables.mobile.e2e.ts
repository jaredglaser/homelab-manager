import type { Page } from '@playwright/test';
import { generateDockerInventorySnapshot } from '@/lib/mock/generators/docker';
import { test, expect } from './fixtures';

const PAGES = [
  { path: '/docker', groups: ['CPU/Mem', 'Disk', 'Network'] },
  { path: '/zfs', groups: ['Capacity', 'Ops', 'Throughput'] },
  { path: '/proxmox', groups: ['CPU / Memory', 'Network', 'Disk I/O', 'Used / Available', 'Usage'] },
];

const LONG_SETTINGS = {
  'general/useAbbreviatedUnits': 'false',
  'docker/decimals/cpu': 'true',
  'docker/decimals/memory': 'true',
  'docker/decimals/diskSpeed': 'true',
  'docker/decimals/networkSpeed': 'true',
  'zfs/decimals/diskSpeed': 'true',
};

const rows = (page: Page) => page.locator('.group.grid');

/** What sticks out sideways: a table or the card around it that scrolls, and a cell whose content is wider than the cell. */
function tooWide(page: Page) {
  return page.evaluate(() => {
    const scrollers = [...document.querySelectorAll('.overflow-x-auto')].filter((el) => el.querySelector('.group.grid'));
    const cells = [...document.querySelectorAll('.group.grid > div, .sticky.grid > div')];
    return [...scrollers, ...cells]
      .filter((el) => el.scrollWidth > el.clientWidth)
      .map((el) => `${el.textContent.slice(0, 40)}: ${el.scrollWidth} in ${el.clientWidth}`);
  });
}

for (const [name, width, settings] of [
  ['402 px', 402, {}],
  ['360 px, with decimals and long units chosen', 360, LONG_SETTINGS],
  ['320 px', 320, {}],
] as const) {
  for (const { path, groups } of PAGES) {
    test(`every metric of the tables on ${path} fits at ${name}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.addInitScript((value) => localStorage.setItem('homelab-demo-settings', JSON.stringify(value)), settings);
      await page.goto(path);
      await expect(rows(page).first()).toBeVisible();
      if (path === '/zfs') await rows(page).filter({ hasText: /^rust/ }).click();

      for (const group of groups) {
        for (const button of await page.getByRole('button', { name: group, exact: true }).all()) await button.click();
        await expect.poll(() => tooWide(page), group).toEqual([]);
      }
    });
  }
}

test('container names with the same start can be told apart at 360 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/docker');
  await expect(rows(page).first()).toBeVisible();

  const names = ['hlm-agent', 'hlm-socket-proxy', 'immich-machine-learning-with-cuda'];
  const [first] = generateDockerInventorySnapshot(new Date());
  const containers = names.map((name) => ({ ...first, containerId: name, name, serviceKey: name }));
  await page.evaluate((payload) => {
    const { __mockMux } = window as unknown as { __mockMux: { emit: (topic: string, kind: string, payload: unknown) => void } };
    __mockMux.emit('inventory', 'data', payload);
  }, { type: 'init', containers });

  for (const name of names) {
    const label = page.getByText(name, { exact: true });
    await expect(label).toBeVisible();
    expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), name).toBe(true);
  }
});

test('a guest shows its state as a dot on a phone and as a word on a computer', async ({ page }) => {
  await page.setViewportSize({ width: 402, height: 800 });
  await page.goto('/proxmox');
  const guest = rows(page).filter({ hasText: 'ubuntu-server' });
  await expect(guest.getByRole('img', { name: 'running' })).toBeVisible();
  await expect(guest.getByText('running', { exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(guest.getByText('running', { exact: true })).toBeVisible();
  await expect(guest.getByRole('img', { name: 'running' })).toBeHidden();
});
