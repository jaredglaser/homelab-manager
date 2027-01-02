import type { Locator, Page } from '@playwright/test';
import { test, expect, expectLiveTextUpdate, zfsCharts } from './fixtures';

const DEGRADED = 'rust on nas01 is degraded. A device has failed or is missing, so the pool has lost redundancy. Your data is still readable.';
const FAULTED = 'system on nas01 is faulted. Data on this pool may be unavailable.';

function setStates(page: Page, states: Record<string, string>) {
  return page.evaluate((value) => {
    (window as unknown as { __mockZfsStates: Record<string, string> }).__mockZfsStates = value;
  }, states);
}

const tableRow = (page: Page, name: RegExp) => page.locator('#zfs-table .group.grid').filter({ hasText: name }).first();

for (const width of [390, 1280]) {
  test(`at ${width} px, a disk that goes offline shows on the disk, its pool, its host and a banner, until it is back`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/zfs');
    await tableRow(page, /^rust/).click();
    await expect(tableRow(page, /^sdc/)).toHaveText(/^sdcOnline/);
    const alerts = page.getByRole('alert');
    await expect(alerts).toHaveCount(0);

    await setStates(page, { rust: 'DEGRADED', 'rust/raidz2-0': 'DEGRADED', 'rust/raidz2-0/sdc': 'OFFLINE', system: 'FAULTED' });
    await expect(alerts).toHaveText([FAULTED, DEGRADED]);
    await expect(tableRow(page, /^sdc/).getByText('Offline', { exact: true })).toBeVisible();
    await expect(tableRow(page, /^rust/).getByText('Degraded', { exact: true })).toBeVisible();
    await expect(tableRow(page, /^nas01/).getByText('Faulted', { exact: true })).toBeVisible();

    await setStates(page, {});
    await expect(alerts).toHaveCount(0);
    await expect(tableRow(page, /^sdc/)).toHaveText(/^sdcOnline/);
    await expect(tableRow(page, /^nas01/).getByTestId('zfs-state-chip')).toHaveCount(0);
  });
}

for (const size of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test(`at ${size.width} x ${size.height}, the pool notices minimize into one button that follows the worst pool`, async ({ page }) => {
    await page.setViewportSize(size);
    await page.goto('/zfs');
    await expect(tableRow(page, /^rust/)).toBeVisible();
    const alerts = page.getByRole('alert');
    const button = (shortTitle: string) => page.getByRole('button', { name: new RegExp(`^${shortTitle}\\.`) });
    const minimize = page.getByRole('button', { name: 'Minimize', exact: true });

    await setStates(page, { rust: 'DEGRADED' });
    await expect(alerts).toHaveText([DEGRADED]);
    await minimize.click();
    await expect(alerts).toHaveCount(0);
    await expect(button('Degraded')).toBeInViewport({ ratio: 1 });
    await expect(button('Degraded')).toHaveClass(/bg-warning/);

    await setStates(page, { rust: 'DEGRADED', system: 'FAULTED' });
    await expect(alerts).toHaveText([FAULTED, DEGRADED]);
    await minimize.click();
    await expect(button('Faulted')).toHaveClass(/bg-destructive/);
    await expect(button('Degraded')).toHaveCount(0);

    await page.addInitScript(() => {
      (window as unknown as { __mockZfsStates: Record<string, string> }).__mockZfsStates = { rust: 'DEGRADED', system: 'FAULTED' };
    });
    await page.reload();
    await expect(button('Faulted')).toBeVisible();
    await expect(alerts).toHaveCount(0);

    await setStates(page, { rust: 'DEGRADED' });
    await expect(button('Degraded')).toBeVisible();
    await expect(alerts).toHaveCount(0);
    await setStates(page, { rust: 'FAULTED' });
    await expect(alerts).toHaveCount(1);
    await minimize.click();
    await setStates(page, {});
    await expect(button('Faulted')).toHaveCount(0);
    await setStates(page, { rust: 'FAULTED' });
    await expect(alerts).toHaveCount(1);

    await minimize.click();
    await button('Faulted').click();
    await expect(alerts).toHaveCount(1);
  });
}

for (const width of [390, 430, 1024, 1440]) {
  test(`at ${width} px, an online disk with a long name keeps its row as high as the others`, async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __mockZfsNames: Record<string, string> }).__mockZfsNames = { sdc: 'ata-WDC_WD120EDAZ-11F3RA0_5PK1ABCD-part1' };
    });
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/zfs');
    await tableRow(page, /^rust/).click();
    const long = tableRow(page, /^ata-WDC/);
    await expect(long.getByTestId('zfs-state-chip')).toBeInViewport({ ratio: 1 });
    expect((await long.boundingBox())!.height).toBe((await tableRow(page, /^sdd/).boundingBox())!.height);
  });
}

test('on a phone, the whole name of a broken disk is shown', async ({ page }) => {
  const name = 'ata-WDC_WD120EDAZ-11F3RA0_5PK1ABCD-part1';
  await page.addInitScript((sdc) => {
    (window as unknown as { __mockZfsNames: Record<string, string> }).__mockZfsNames = { sdc };
  }, name);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/zfs');
  await tableRow(page, /^rust/).click();
  await setStates(page, { 'rust/raidz2-0/sdc': 'FAULTED' });
  await expect(tableRow(page, /^ata-WDC/).getByText('Faulted')).toBeVisible();
  const isCut = await tableRow(page, /^ata-WDC/).getByText(name).evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(isCut).toBe(false);
});

test('on a phone, the longest state leaves the name and the numbers of its row in view', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/zfs');
  await setStates(page, { application: 'UNAVAIL' });

  for (const [group, value] of [['Capacity', /^[\d.]+T$/], ['Ops', /^\d+ops\/s$/]] as const) {
    await page.getByRole('button', { name: group, exact: true }).click();
    const pool = tableRow(page, /^applic/);
    const chip = pool.getByText('Unavailable', { exact: true });
    await expect(chip).toBeInViewport({ ratio: 1 });
    const name = (await pool.getByText('application', { exact: true }).boundingBox())!;
    expect(name.width).toBeGreaterThan(70);
    const cells = pool.locator('> div');
    const numberLeft = (await cells.nth(1).boundingBox())!.x;
    const chipBox = (await chip.boundingBox())!;
    expect(chipBox.x + chipBox.width).toBeLessThan(numberLeft);
    await expect(cells.nth(1)).toHaveText(value);
    await expect(cells.nth(1)).toBeInViewport({ ratio: 1 });
  }
});

test('renders the ZFS pool hierarchy', async ({ page }) => {
  await page.goto('/zfs');

  await expect(page.getByText(/pools/).first()).toBeVisible();
  await expect(page.getByText(/disks/).first()).toBeVisible();

  // Pool, then a vdev nested under it (tree data via getSubRows).
  await expect(page.getByText('nas01').first()).toBeVisible();
  await expect(page.getByText('mirror-0').first()).toBeVisible();
});

test('shows the device groups of a pool inside it, under their labels', async ({ page }) => {
  await page.goto('/zfs');

  await page.locator('[role="button"]').filter({ hasText: /^rust/ }).first().click();

  for (const label of ['Special devices', 'Dedup devices', 'Log devices', 'Cache devices', 'Spares']) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
});

test('streams live ZFS stats that change over time', async ({ page }) => {
  await page.goto('/zfs');
  await expect(page.getByText('nas01').first()).toBeVisible();

  await expectLiveTextUpdate(
    page.locator('[role="button"]').filter({ hasText: 'nas01' }),
  );
});

const chartsBar = (page: Page) => page.getByRole('separator', { name: 'Resize the charts', exact: true });
const tablePart = (page: Page) => page.locator('#zfs-table');
const chartsPart = (page: Page) => page.locator('#zfs-charts');

async function openWithPools(page: Page, pools: number, size = { width: 1280, height: 800 }) {
  await page.setViewportSize(size);
  await page.addInitScript((count) => {
    (window as unknown as { __mockZfsPoolCount: number }).__mockZfsPoolCount = count;
  }, pools);
  await page.goto('/zfs');
  await expect(zfsCharts(page)).toHaveCount(pools);
}

async function heightOf(part: Locator): Promise<number> {
  return (await part.boundingBox())!.height;
}

async function chartsShare(page: Page): Promise<number> {
  const charts = await heightOf(chartsPart(page));
  return charts / (charts + (await heightOf(tablePart(page))));
}

async function dragBar(page: Page, by: number) {
  const { x, y, width, height } = (await chartsBar(page).boundingBox())!;
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.mouse.move(x + width / 2, y + height / 2 + by, { steps: 5 });
  await page.mouse.up();
}

test('one to three pools keep their charts whole, and more take half of the space and scroll', async ({ page }) => {
  await openWithPools(page, 3);
  for (const height of [700, 800]) {
    await page.setViewportSize({ width: 1280, height });
    await expect.poll(() => heightOf(chartsPart(page))).toBeCloseTo(322, 0);
    await expect(zfsCharts(page).last()).toBeInViewport({ ratio: 1 });
  }

  await page.evaluate(() => {
    (window as unknown as { __mockZfsPoolCount: number }).__mockZfsPoolCount = 10;
  });
  await expect(zfsCharts(page)).toHaveCount(10);
  await expect.poll(() => chartsShare(page)).toBeCloseTo(0.5, 2);

  await chartsPart(page).hover();
  await page.mouse.wheel(0, 5000);
  await expect(zfsCharts(page).last()).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Pool I/O Speed')).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Utilization', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('the charts keep one height where they need about half of the space', async ({ page }) => {
  await openWithPools(page, 4, { width: 1280, height: 1311 });
  // Two rows of charts are exactly half of the space here, where rounding can make the height flip on every frame.
  await page.setViewportSize({ width: 1280, height: 1312 });
  await expect.poll(() => heightOf(chartsPart(page))).toBeCloseTo(590, -1);
  const heights = await chartsPart(page).evaluate(async (part) => {
    const seen = new Set<number>();
    for (let frame = 0; frame < 20; frame++) {
      await new Promise(requestAnimationFrame);
      seen.add(part.getBoundingClientRect().height);
    }
    return [...seen];
  });
  expect(heights).toHaveLength(1);
});

test('the table keeps about four rows and scrolls under its column titles', async ({ page }) => {
  await openWithPools(page, 10);
  await dragBar(page, -700);
  await expect.poll(() => heightOf(tablePart(page))).toBe(200);

  await tablePart(page).hover();
  await page.mouse.wheel(0, 5000);
  await expect(tablePart(page).getByText('tank9', { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Utilization', { exact: true })).toBeInViewport({ ratio: 1 });
});

test('the bar stays where it was left after a reload, a new pool and a smaller window', async ({ page }) => {
  await openWithPools(page, 4, { width: 1280, height: 1080 });
  await dragBar(page, 303);
  const left = await chartsShare(page);
  expect(left).toBeCloseTo(0.18, 2);

  await page.reload();
  await expect(zfsCharts(page)).toHaveCount(4);
  await expect.poll(() => chartsShare(page)).toBeCloseTo(left, 2);

  await page.evaluate(() => {
    (window as unknown as { __mockZfsPoolCount: number }).__mockZfsPoolCount = 5;
  });
  await expect(zfsCharts(page)).toHaveCount(5);
  expect(await chartsShare(page)).toBeCloseTo(left, 2);

  await page.setViewportSize({ width: 1280, height: 1040 });
  await expect.poll(() => chartsShare(page)).toBeCloseTo(left, 2);
  await page.setViewportSize({ width: 1280, height: 700 });
  await expect.poll(() => heightOf(chartsPart(page))).toBeCloseTo(160, 0);
  await page.reload();
  await expect(zfsCharts(page)).toHaveCount(4);
  await expect.poll(() => heightOf(chartsPart(page))).toBeCloseTo(160, 0);

  await page.setViewportSize({ width: 1280, height: 699 });
  await expect(chartsBar(page)).toHaveCount(0);
  await zfsCharts(page).last().scrollIntoViewIfNeeded();
  await expect(zfsCharts(page).last()).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 1280, height: 1080 });
  await expect.poll(() => chartsShare(page)).toBeCloseTo(left, 2);
});

test('dragging the bar to the bottom closes the charts to their title until a drag or a double click', async ({ page }) => {
  await openWithPools(page, 4);
  const title = page.getByText('Pool I/O Speed');
  const chart = zfsCharts(page).first();

  await dragBar(page, 600);
  await page.reload();
  // The bottom 12 of the title's 52 px are padding, so 0.9 still means all of its text.
  await expect(title).toBeInViewport({ ratio: 0.9 });
  await expect(chart).not.toBeInViewport();
  await title.hover();
  await page.mouse.wheel(0, 400);

  await dragBar(page, -300);
  await expect(chart).toBeInViewport({ ratio: 1 });

  await dragBar(page, 600);
  await expect(chart).not.toBeInViewport();
  await chartsBar(page).dblclick();
  await expect(chart).toBeInViewport({ ratio: 1 });
  expect(await chartsShare(page)).toBeCloseTo(0.5, 2);
});

test('a window under 1024 px wide has no bar', async ({ page }) => {
  await openWithPools(page, 4, { width: 1023, height: 800 });
  await expect(chartsBar(page)).toHaveCount(0);
});
