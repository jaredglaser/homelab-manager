import type { Page } from '@playwright/test';
import { test, expect, showContainers } from './fixtures';

const BIG_HOST = '192.168.1.20';
const SMALL_HOST = '192.168.1.10';
const COUNT = 212;

const host = (page: Page, id: string) => page.locator(`[data-host-id="${id}"]`);

/** Each container row of the big host: its name and where it starts and ends, from top to bottom. */
function readRows(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-index]')].map((wrapper) => {
      const { top, bottom } = wrapper.getBoundingClientRect();
      return { name: /many-\d+/.exec(wrapper.textContent)?.[0] ?? '', top: Math.round(top), bottom: Math.round(bottom) };
    }).sort((a, b) => a.top - b.top),
  );
}

/** Fails when a visible part of the table below the big host has no row, or two rows overlap. */
async function expectNoGaps(page: Page) {
  const view = await page.locator('.sticky.grid').first().evaluate((heading) => {
    const { top, bottom } = heading.closest('.overflow-y-auto')!.getBoundingClientRect();
    return { top: top + heading.getBoundingClientRect().height, bottom };
  });
  await expect(async () => {
    const hostBottom = await host(page, BIG_HOST).evaluate((el) => el.getBoundingClientRect().bottom);
    if (hostBottom >= view.bottom) return;
    const shown = (await readRows(page)).filter((row) => row.bottom > view.top && row.top < view.bottom);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown[0].top).toBeLessThanOrEqual(Math.max(view.top, hostBottom) + 1);
    for (const [i, row] of shown.entries()) {
      if (i > 0) expect(Math.abs(row.top - shown[i - 1].bottom), `${row.name} follows ${shown[i - 1].name}`).toBeLessThanOrEqual(1);
    }
    if (shown.at(-1)!.name !== `many-${COUNT - 1}`) expect(shown.at(-1)!.bottom).toBeGreaterThanOrEqual(view.bottom - 1);
  }).toPass({ timeout: 3000 });
}

async function openPage(page: Page, width: number) {
  await page.setViewportSize({ width, height: 700 });
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await showContainers(page, { [SMALL_HOST]: 12, [BIG_HOST]: COUNT });
  await expect(host(page, BIG_HOST)).toBeAttached();
}

const wheelOverTable = async (page: Page, pixels: number) => {
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, pixels);
};

// A host that is still opening makes the page longer, so one turn of the wheel may stop short of the end.
const scrollToEnd = (page: Page) =>
  expect(async () => {
    await wheelOverTable(page, 20_000);
    await expect(page.getByText(`many-${COUNT - 1}`)).toBeInViewport({ timeout: 500 });
  }).toPass({ timeout: 5000 });

for (const width of [390, 1600]) {
  test(`at ${width} px, a host with ${COUNT} containers draws only the rows in view and shows each one once`, async ({ page }) => {
    await openPage(page, width);

    const scrollHeight = () => page.locator('.overflow-y-auto:has(> .grid > div > .sticky)').evaluate((el) => el.scrollHeight);
    const heightAtStart = await scrollHeight();
    const seen: string[] = [];
    for (let step = 0; step < 40 && seen.at(-1) !== `many-${COUNT - 1}`; step++) {
      await expectNoGaps(page);
      const names = (await readRows(page)).map((row) => row.name);
      expect(names.length).toBeLessThan(80);
      expect(new Set(names).size).toBe(names.length);
      seen.push(...names.filter((name) => !seen.includes(name)));
      await wheelOverTable(page, 400);
    }
    expect(await scrollHeight(), 'the scrollbar does not jump').toBe(heightAtStart);
    expect(seen).toEqual(Array.from({ length: COUNT }, (_, i) => `many-${String(i).padStart(3, '0')}`));
  });
}

test('closing and opening hosts while scrolled down leaves no gap', async ({ page }) => {
  await openPage(page, 1600);
  await expectNoGaps(page);
  await host(page, SMALL_HOST).click();
  await expectNoGaps(page);
  await host(page, BIG_HOST).click();
  await expect(page.locator('[data-index]')).toHaveCount(0);
  await host(page, BIG_HOST).click();
  await expectNoGaps(page);
  await host(page, SMALL_HOST).click();
  await expectNoGaps(page);

  await scrollToEnd(page);
  await expectNoGaps(page);
});

test('scrolling after closing a long host above leaves no gap', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 700 });
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await showContainers(page, { [SMALL_HOST]: 60, [BIG_HOST]: COUNT });
  await expect(host(page, BIG_HOST)).toBeAttached();
  await host(page, SMALL_HOST).click();
  await expect(host(page, BIG_HOST)).toBeInViewport();
  await wheelOverTable(page, 4000);
  await expectNoGaps(page);
});

test('opened details and the keyboard focus survive scrolling away', async ({ page }) => {
  await openPage(page, 1600);
  const opened = page.locator('[data-index="3"]');
  await opened.getByRole('button').first().click();
  const logs = opened.getByRole('button', { name: 'Logs', exact: true });
  await expect(logs).toBeVisible();
  await expectNoGaps(page);
  await logs.evaluate((el) => { el.dataset.sameElement = 'yes'; });
  await page.locator('[data-index="5"]').getByRole('button').first().focus();

  await scrollToEnd(page);
  await expectNoGaps(page);
  await page.keyboard.press('Tab');
  await expect(page.locator('[data-index="6"]').getByRole('button').first()).toBeFocused();
  await expect(page.locator('[data-index="6"]')).toBeInViewport();
  await expectNoGaps(page);
  await expect(logs).toHaveAttribute('data-same-element', 'yes');
});
