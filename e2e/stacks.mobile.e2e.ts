import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';

const FILTERS = '[data-slot="toggle-group"]';
const TABS = '[data-slot="tabs"]';

const stackPage = (page: Page) => page.locator('div', { has: page.getByRole('heading', { level: 2 }) }).filter({ has: page.locator(TABS) }).last();

async function pastTheEdge(page: Page, scrolling: string): Promise<string[]> {
  return await stackPage(page).evaluate((root, skipped) => {
    const { left, right } = root.getBoundingClientRect();
    if (Math.abs(left - (innerWidth - right)) > 1) return [`page at ${left} to ${right}`];
    return [...root.querySelectorAll(`*:not(:is(${skipped}) *)`)]
      .filter((el) => el.getBoundingClientRect().right > right + 0.5)
      .map((el) => el.outerHTML.slice(0, 150));
  }, `${scrolling}, .monaco-editor`);
}

const boxes = (buttons: Locator) => buttons.evaluateAll((all) => all.map((el) => {
  const { left, right, top, width } = el.getBoundingClientRect();
  return { left: Math.round(left), right: Math.round(right), top: Math.round(top), width: Math.round(width) };
}));

const named = (page: Page, names: string[]) => page.getByRole('button', { name: new RegExp(`^(${names.join('|')})$`) });
const barButtons = (page: Page) => named(page, ['Deploy', 'Update images', 'Teardown', 'Delete Stack']);

for (const { width, scrolling } of [{ width: 375, scrolling: FILTERS }, { width: 320, scrolling: `${FILTERS}, ${TABS}` }]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 812 } });

    test('every tab fits the page', async ({ page }) => {
      await page.goto('/stacks/plex');
      for (const [tab, shown] of [
        ['Compose', page.locator('.monaco-editor').first()],
        ['Secrets', page.getByText('Save changes')],
        ['Containers', page.getByText('Check for updates')],
        ['Deploys', page.getByRole('button', { name: 'Approve' })],
      ] as const) {
        await page.getByRole('tab', { name: tab }).click();
        await expect(shown).toBeVisible();
        expect(await pastTheEdge(page, scrolling), tab).toEqual([]);
      }
    });

    test('a long stack or container name is cut and pushes nothing out', async ({ page }) => {
      await page.goto('/stacks/monitoring');
      await page.getByRole('tab', { name: 'Containers' }).click();
      for (const name of [page.getByRole('heading', { name: 'monitoring' }), page.getByText('grafana', { exact: true })]) {
        const cut = await name.evaluate((el) => {
          el.textContent = 'a-very-long-name-'.repeat(8);
          return el.scrollWidth > el.clientWidth;
        });
        expect(cut).toBe(true);
      }
      expect(await pastTheEdge(page, scrolling)).toEqual([]);
    });

    test('every line of buttons runs from edge to edge', async ({ page }) => {
      await page.goto('/stacks/monitoring');
      await page.getByRole('tab', { name: 'Containers' }).click();
      const [left, right] = await stackPage(page).evaluate((el) => [el.getBoundingClientRect().left, el.getBoundingClientRect().right]);

      const bar = await boxes(barButtons(page));
      expect(new Set(bar.map((box) => box.width)).size).toBe(1);
      expect(new Set(bar.map((box) => box.top)).size).toBe(width === 320 ? 4 : 2);
      const stackControls = await boxes(named(page, ['Start', 'Stop', 'Restart', 'Recreate', 'Check for updates']));
      for (const buttons of [bar, stackControls]) {
        const firsts = buttons.filter((box, i) => box.top !== buttons[i - 1]?.top);
        const lasts = buttons.filter((box, i) => box.top !== buttons[i + 1]?.top);
        expect(firsts.map((box) => box.left)).toEqual(firsts.map(() => left));
        expect(lasts.map((box) => box.right)).toEqual(lasts.map(() => right));
      }
    });
  });
}

for (const { width, edge } of [{ width: 375, edge: 'left' }, { width: 1280, edge: 'right' }] as const) {
  test(`the deploy times line up at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await page.goto('/stacks/plex');
    await page.getByRole('tab', { name: 'Deploys' }).click();
    await expect(page.getByRole('button', { name: 'Approve' })).toBeVisible();

    const times = await boxes(page.getByText(/^\S+ \d+:\d\d:\d\d/));
    expect(times.length).toBeGreaterThan(2);
    expect(new Set(times.map((time) => time[edge])).size).toBe(1);
  });
}
