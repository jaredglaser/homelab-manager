import type { Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';
import { barButtons, boxes, deployTimes, openStackTab } from './stack-page';

const FILTERS = '[data-slot="toggle-group"]';
const TABS = '[data-slot="tabs"]';
const LONG_SECRET = 'AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET';
const VIEWER_COPY = 'Your role can view but not change things. Ask an operator or admin.';

const stackPage = (page: Page) => page.locator('div', { has: page.getByRole('heading', { level: 2 }) }).filter({ has: page.locator(TABS) }).last();

async function pastTheEdge(page: Page, scrolling: string): Promise<string[]> {
  return await stackPage(page).evaluate((root, skipped) => {
    const { left, right } = root.getBoundingClientRect();
    if (Math.abs(left - (innerWidth - right)) > 1) return [`page at ${left} to ${right}`];
    const scrollsSideways = (el: Element) => el.scrollWidth > el.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(el).overflowX);
    return [...root.querySelectorAll(`*:not(:is(${skipped}), :is(${skipped}) *)`)]
      .filter((el) => el.getBoundingClientRect().right > right + 0.5 || scrollsSideways(el))
      .map((el) => el.outerHTML.slice(0, 150));
  }, `${scrolling}, .monaco-editor`);
}

for (const { width, scrolling } of [{ width: 375, scrolling: FILTERS }, { width: 320, scrolling: `${FILTERS}, ${TABS}` }]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 812 } });

    test('every tab fits the page', async ({ page }) => {
      const approve = page.getByRole('button', { name: 'Approve' });
      const reject = page.getByRole('button', { name: 'Reject' });
      await overrideServerFn(page, 'getStackVariableValues', { [LONG_SECRET]: '' });
      await page.goto('/stacks/plex');
      const title = page.getByText('docker-compose.yml');
      await expect(title).toBeVisible();
      const [{ top, bottom }] = await boxes(title);
      expect(bottom - top).toBeLessThan(30);
      const editor = page.locator('.monaco-editor').first();
      await editor.locator('.view-line').first().click();
      const untouched = await boxes(editor);
      await page.keyboard.type('#');
      await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
      expect(await boxes(editor)).toEqual(untouched);

      await page.getByRole('tab', { name: 'Secrets' }).click();
      const secretField = page.getByLabel(`${LONG_SECRET} value`);
      await expect(secretField).toBeVisible();
      const secretName = page.getByText(LONG_SECRET, { exact: true });
      expect(await secretName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false);
      expect((await boxes(secretName))[0].bottom).toBeLessThanOrEqual((await boxes(secretField))[0].top);
      for (const [tab, shown] of [
        ['Compose', editor],
        ['Secrets', secretField],
        ['Containers', page.getByText('Check for updates')],
        ['Deploys', approve],
      ] as const) {
        await page.getByRole('tab', { name: tab }).click();
        await expect(shown).toBeVisible();
        expect(await pastTheEdge(page, scrolling), tab).toEqual([]);
      }
      expect(await page.locator(TABS).evaluate((el) => el.scrollLeft > 0)).toBe(scrolling.includes(TABS));

      const filterLine = page.locator(FILTERS).locator('..');
      expect((await boxes(filterLine.locator('> :last-child')))[0].right).toBe((await boxes(filterLine))[0].right);

      expect((await boxes(approve))[0].top).toBe((await boxes(reject))[0].top);
      await approve.click();
      await expect(page.getByText('Deploy of nas01/plex (git push) succeeded')).toBeVisible();
      await reject.click();
      await expect(page.getByText('Deploy rejected for nas01/plex')).toBeVisible();
    });

    test('a long word in an opened deploy log wraps', async ({ page }) => {
      const digest = `sha256:${'0123456789abcdef'.repeat(8)}`;
      await overrideServerFn(page, 'getDeployHistory', [{
        id: 1, stack: 'plex', host: 'nas01', commitSha: 'a1b2c3d', envHash: 'abc123', status: 'succeeded', trigger: 'ui', action: 'deploy',
        forceRecreate: false, logs: `plex Pulled ${digest}`, createdAt: '2026-01-15T12:00:00.000Z',
      }]);
      await openStackTab(page, 'plex', 'Deploys');
      await page.getByText('a1b2c3d').click();
      await expect(page.getByText(digest)).toBeVisible();
      expect(await pastTheEdge(page, scrolling)).toEqual([]);
    });

    test('a long stack or container name is cut and pushes nothing out', async ({ page }) => {
      await openStackTab(page, 'monitoring', 'Containers');
      for (const name of [page.getByRole('heading', { name: 'monitoring' }), page.getByText('grafana', { exact: true })]) {
        const cut = await name.evaluate((el) => {
          el.textContent = 'a-very-long-name-'.repeat(8);
          return el.scrollWidth > el.clientWidth;
        });
        expect(cut).toBe(true);
      }
      await expect(page.getByText('paused', { exact: true })).toBeVisible();
      expect(await pastTheEdge(page, scrolling)).toEqual([]);
    });
  });
}

for (const { width, barLines } of [{ width: 375, barLines: 2 }, { width: 360, barLines: 2 }, { width: 320, barLines: 4 }]) {
  test(`every line of buttons runs from edge to edge at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await openStackTab(page, 'monitoring', 'Containers');
    const [{ left, right }] = await boxes(stackPage(page));

    const bar = await boxes(barButtons(page));
    const gaps = bar.slice(1).map((box, i) => (box.top === bar[i].top ? box.left - bar[i].right : box.top - bar[i].bottom));
    expect(new Set(bar.map((box) => box.width)).size).toBe(1);
    expect(new Set(bar.map((box) => box.top)).size).toBe(barLines);
    expect(new Set(gaps).size).toBe(1);
    const stackControls = await boxes(page.getByRole('button', { name: /^(Start|Stop|Restart|Recreate|Check for updates)$/ }));
    expect(stackControls).toHaveLength(5);
    for (const buttons of [bar, stackControls]) {
      const firsts = buttons.filter((box, i) => box.top !== buttons[i - 1]?.top);
      const lasts = buttons.filter((box, i) => box.top !== buttons[i + 1]?.top);
      expect(firsts.map((box) => box.left)).toEqual(firsts.map(() => left));
      expect(lasts.map((box) => box.right)).toEqual(lasts.map(() => right));
    }
  });
}

for (const width of [375, 767]) {
  test(`the buttons of a container stand below its name at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await openStackTab(page, 'plex', 'Containers');
    const [name] = await boxes(page.getByText('plex', { exact: true }).last());
    const buttons = await boxes(page.getByRole('button', { name: /^(Image versions|(Start|Stop|Restart) plex|Logs|Terminal)$/ }));
    expect(buttons).toHaveLength(6);
    expect(new Set(buttons.map((box) => box.top)).size).toBe(1);
    expect(buttons[0].top).toBeGreaterThanOrEqual(name.bottom);
  });
}

test.describe('at 375 px', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test.describe('with a running deploy and a waiting push', () => {
    test.use({ hasTouch: true });

    test('both can be cancelled, and a tap says why it is blocked', async ({ page }) => {
      const replacing = 'A container is being replaced. Stopping now could leave it off.';
      const deploy = { stack: 'plex', host: 'nas01', envHash: '', trigger: 'git_push', action: 'deploy', forceRecreate: false, logs: null };
      await page.addInitScript((records) => Object.assign(window, { __mockDeploys: records }), [
        { ...deploy, id: 903, commitSha: '9d8c7b6', status: 'queued', createdAt: '2026-01-15T12:04:00.000Z' },
        { ...deploy, id: 902, commitSha: '4e5f6a7', status: 'in_progress', cancelState: 'possible', createdAt: '2026-01-15T12:03:00.000Z' },
        { ...deploy, id: 901, commitSha: '1b2c3d4', status: 'in_progress', cancelState: 'replacing', createdAt: '2026-01-15T12:02:00.000Z' },
      ]);
      await openStackTab(page, 'plex', 'Deploys');
      const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
      await expect(cancel).toHaveCount(3);
      expect(await pastTheEdge(page, FILTERS)).toEqual([]);

      await cancel.nth(2).tap({ force: true });
      await expect(page.locator('[data-slot="tooltip-content"]', { hasText: replacing })).toBeVisible();

      await cancel.nth(0).tap();
      await expect(cancel).toHaveCount(2);
      await cancel.nth(0).tap();
      await expect(page.getByText('Cancelled. Your containers were not changed.')).toBeVisible();
      await expect(cancel).toHaveCount(1);
    });
  });

  test('the deploy times line up', async ({ page }) => {
    const times = await deployTimes(page);
    expect(times.length).toBeGreaterThan(2);
    expect(new Set(times.map((time) => time.left)).size).toBe(1);
  });

  test('a viewer sees the bar off, and a tap gives the reason', async ({ page }) => {
    await overrideServerFn(page, 'getSession', { id: 7, email: 'viewer@example.com', name: 'viewer', role: 'viewer' });
    await page.goto('/stacks/monitoring');
    await expect(barButtons(page)).toHaveCount(4);
    for (const button of await barButtons(page).all()) {
      await expect(button).toHaveAttribute('aria-disabled', 'true');
      await button.tap({ force: true });
      await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(VIEWER_COPY);
    }
  });
});
