import type { Page } from '@playwright/test';
import { generateDockerInventorySnapshot } from '@/lib/mock/generators/docker';
import { test, expect } from './fixtures';

// Shows scrollbars, which headless Chromium hides. The vertical scrollbar of a table takes 15 px from the tables nested in it, and that must not move their columns.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const row = (page: Page, name: RegExp) => page.locator('.group.grid').filter({ hasText: name }).first();

/** The heading and every row on the page: where each cell starts, its text, and whether its content fits. */
function readTable(page: Page) {
  return page.evaluate(() => {
    const heading = document.querySelector('.sticky.grid')!;
    const read = (line: Element) =>
      [...line.children].map((cell) => ({
        left: Math.round(cell.getBoundingClientRect().left),
        text: cell.textContent,
        fits: cell.scrollWidth <= cell.clientWidth,
      }));
    return { heading: read(heading), rows: [...document.querySelectorAll('.group.grid')].map(read) };
  });
}

async function expectRowsUnder(page: Page, headings: string[], values?: RegExp) {
  await expect(async () => {
    const { heading, rows } = await readTable(page);
    expect(heading.map((cell) => cell.text)).toEqual(['Name', ...headings]);
    expect(rows.length).toBeGreaterThan(5);
    for (const cells of rows) {
      expect(cells.map((cell) => cell.left)).toEqual(heading.map((cell) => cell.left));
      for (const cell of cells.slice(1)) {
        expect(cell.fits, `"${cell.text}" stays inside its column`).toBe(true);
        if (values) expect(cell.text).toMatch(values);
      }
    }
  }).toPass({ timeout: 5000 });
}

const choose = (page: Page, group: string) => page.getByRole('button', { name: group, exact: true }).click();

const DOCKER_HEADINGS = ['CPU', 'RAM', 'Disk Read', 'Disk Write', 'Net RX', 'Net TX'];
const ZFS_HEADINGS = ['Capacity', 'Read Ops/s', 'Write Ops/s', 'Read', 'Write', 'Utilization'];

for (const width of [390, 768, 1000]) {
  test(`at ${width} px, container rows show the chosen metrics under their headings`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/docker');
    await expect(row(page, /nginx-proxy/)).toBeVisible();

    await expectRowsUnder(page, ['CPU', 'RAM'], /^(—|[\d.]+(%|[KMGT]))$/);
    await choose(page, 'Disk');
    await expectRowsUnder(page, ['Disk Read', 'Disk Write'], /^(—|[\d.]+[KMGT]?B?\/s)$/);
    await choose(page, 'Network');
    await expectRowsUnder(page, ['Net RX', 'Net TX'], /^(—|[\d.]+[KMGT]?b?(ps|\/s))$/);
  });

  test(`at ${width} px, pool, group, vdev and disk rows show the chosen metrics under their headings`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/zfs');
    await row(page, /^rust/).click();
    await row(page, /^Special devices/).click();

    await expectRowsUnder(page, ['Capacity'], /^(—|[\d.]+[KMGT])$/);
    await choose(page, 'Ops');
    await expectRowsUnder(page, ['Read Ops/s', 'Write Ops/s'], /^(—|\d+ops\/s)$/);
    await choose(page, 'Throughput');
    await expectRowsUnder(page, ['Read', 'Write', 'Utilization']);
  });
}

test('rows opened after the group was changed show that group', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/zfs');
  await expect(row(page, /^rust/)).toBeVisible();
  await choose(page, 'Ops');
  await row(page, /^rust/).click();
  await expect(row(page, /^sdc/)).toBeVisible();
  await expectRowsUnder(page, ['Read Ops/s', 'Write Ops/s'], /^(—|\d+ops\/s)$/);

  await page.goto('/docker');
  await row(page, /192\.168\.1\.10/).click();
  await expect(row(page, /nginx-proxy/)).toBeHidden();
  await choose(page, 'Disk');
  await row(page, /192\.168\.1\.10/).click();
  await expect(row(page, /nginx-proxy/)).toBeVisible();
  await expectRowsUnder(page, ['Disk Read', 'Disk Write'], /^(—|[\d.]+[KMGT]?B?\/s)$/);
});

test('in a window too small even for the narrow columns, scrolling sideways shows the last column of every row', async ({ page }) => {
  await page.setViewportSize({ width: 300, height: 700 });
  await page.addInitScript(() => localStorage.setItem('homelab-demo-settings', JSON.stringify({ 'zfs/decimals/diskSpeed': 'true' })));
  await page.goto('/zfs');
  await expect(row(page, /^rust/)).toBeVisible();
  await choose(page, 'Throughput');

  await row(page, /^rust/).hover();
  await page.mouse.wheel(400, 0);
  await expect(page.getByText('Utilization', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(row(page, /^rust/).locator('> div').last()).toBeInViewport({ ratio: 1 });
});

for (const width of [1280, 1420, 1428, 1435, 1442, 1450, 1600]) {
  test(`at ${width} px, every metric shows and all rows keep the columns of the heading`, async ({ page }) => {
    await page.setViewportSize({ width, height: 500 });
    await page.goto('/docker');
    await expect(row(page, /nginx-proxy/)).toBeVisible();
    await expectRowsUnder(page, DOCKER_HEADINGS);
    await expect(row(page, /nginx-proxy/).locator('canvas')).toHaveCount(width >= 1428 ? 6 : 0);

    await page.goto('/zfs');
    await row(page, /^rust/).click();
    await row(page, /^Special devices/).click();
    await expectRowsUnder(page, ZFS_HEADINGS);
  });
}

for (const width of [390, 1280, 1435]) {
  test(`at ${width} px, a host with 200 containers keeps its rows under the headings`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/docker');
    await expect(row(page, /nginx-proxy/)).toBeVisible();

    const [first] = generateDockerInventorySnapshot(new Date());
    const containers = Array.from({ length: 200 }, (_, i) => ({ ...first, containerId: `many-${i}`, name: `many-${i}`, serviceKey: `many-${i}` }));
    await page.evaluate((payload) => {
      const { __mockMux } = window as unknown as { __mockMux: { emit: (topic: string, kind: string, payload: unknown) => void } };
      __mockMux.emit('inventory', 'data', payload);
    }, { type: 'init', containers });
    await expect(row(page, /many-0/)).toBeVisible();

    await expectRowsUnder(page, width < 1024 ? ['CPU', 'RAM'] : DOCKER_HEADINGS);
  });
}

test('the details of an opened container are as wide as the visible part of a phone screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/docker');
  await row(page, /nginx-proxy/).click();

  const details = page.locator('.bg-level1').filter({ has: page.getByRole('button', { name: 'Logs', exact: true }) }).first();
  await expect.poll(async () => (await details.boundingBox())?.width).toBe(375);
});

test('the Proxmox columns stay still in a window where they only just fit', async ({ page }) => {
  await page.setViewportSize({ width: 1420, height: 2000 });
  await page.goto('/proxmox');
  const guests = page.locator('.bg-card').filter({ has: row(page, /ubuntu-server/) }).last();
  await expect(row(page, /ubuntu-server/)).toBeVisible();
  const { y, height } = (await guests.boundingBox())!;
  // The window is 7 px higher than the page needs. If the table got too wide here, its 15 px horizontal scrollbar would no longer fit, a vertical scrollbar would make the table narrower, and the columns would switch back and forth.
  await page.setViewportSize({ width: 1430, height: Math.ceil(y + height) + 7 });

  const widths = await page.locator('.sticky.grid').first().evaluate(async (heading) => {
    const seen = new Set<string>();
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      seen.add((heading as HTMLElement).style.gridTemplateColumns);
    }
    return [...seen];
  });
  expect(widths).toHaveLength(1);
});
