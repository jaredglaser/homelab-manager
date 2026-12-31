import type { Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';
import { barButtons, boxes, deployTimes, isUncovered, lineInTheMiddle, lineNumberOf, openLongFileWithWarning, openStackTab } from './stack-page';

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
      await expect(page.getByText('Deploy of nas01/plex succeeded')).toBeVisible();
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

async function swipeUp(page: Page, x: number, from: number, distance: number) {
  const touch = await page.context().newCDPSession(page);
  const steps = 10;
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from }] });
  for (let step = 1; step <= steps; step++) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: from - (distance * step) / steps }] });
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** The height in which a finger would hit the text of the editor and nothing on top of it. */
const visibleEditorHeight = (page: Page) => page.locator('.monaco-editor').first().evaluate((el) => {
  const { left, width } = el.getBoundingClientRect();
  return Array.from({ length: innerHeight }, (_, y) => document.elementFromPoint(left + width / 2, y)).filter((hit) => hit && el.contains(hit)).length;
});

for (const { width, height, atLeast } of [
  { width: 360, height: 640, atLeast: 240 },
  { width: 390, height: 844, atLeast: 400 },
  { width: 640, height: 360, atLeast: 120 },
  { width: 844, height: 390, atLeast: 120 },
]) {
  test.describe(`a long compose file with a drift warning at ${width} x ${height}`, () => {
    test.use({ viewport: { width, height } });

    test('swipes on the page and on the text make room for the editor', async ({ page }) => {
      await openLongFileWithWarning(page);
      const title = page.getByText('docker-compose.yml');
      await swipeUp(page, 100, (await boxes(title))[0].top, height * 0.3);
      await expect.poll(() => visibleEditorHeight(page)).toBeGreaterThan(40);
      const [editor] = await boxes(page.locator('.monaco-editor').first());
      for (let swipe = 0; swipe < 3; swipe++) await swipeUp(page, width / 2, Math.max(editor.top, height * 0.6), height * 0.3);
      await expect.poll(() => visibleEditorHeight(page)).toBeGreaterThanOrEqual(atLeast);
      await expect(page.getByRole('button', { name: 'Save & Commit' })).toBeInViewport({ ratio: 1 });
      const warning = page.getByRole('button', { name: 'Adopt host version' });
      await expect(warning).not.toBeInViewport();
      const [{ top }] = await boxes(page.locator('.monaco-editor').first().locator('xpath=ancestor::*[contains(@class, "phone:block")]'));
      for (let swipe = 0; swipe < 8; swipe++) await swipeUp(page, width / 2, Math.max(top + 100, height * 0.4), -height * 0.25);
      await expect(warning).toBeInViewport({ ratio: 1 });
    });
  });
}

test('a tab opens at its start after another one was scrolled far down', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await overrideServerFn(page, 'getDeployHistory', Array.from({ length: 60 }, (_, i) => ({
    id: 60 - i, stack: 'plex', host: 'nas01', commitSha: `a1b2c${10 + i}`, envHash: 'abc123', status: 'succeeded', trigger: 'ui', action: 'deploy',
    forceRecreate: false, logs: null, createdAt: '2026-01-15T12:00:00.000Z',
  })));
  await openLongFileWithWarning(page);
  // The page can't scroll that far until the editor has measured its text.
  await expect.poll(() => page.locator('.monaco-editor').first().evaluate((el) => {
    const scroller = el.closest('.phone\\:block');
    if (scroller) scroller.scrollTop = 1500;
    return scroller?.scrollTop;
  })).toBe(1500);
  await page.getByRole('tab', { name: 'Deploys' }).tap();
  const newest = page.getByText('a1b2c10', { exact: true });
  await expect(newest).toBeInViewport({ ratio: 1 });
  expect(await isUncovered(newest)).toBe(true);
});

test.describe('typing in a long compose file', () => {
  test.use({ viewport: { width: 360, height: 640 } });

  test('changes the tapped line, and the cursor stays above the keyboard', async ({ page }) => {
    await openLongFileWithWarning(page);
    for (let swipe = 0; swipe < 5; swipe++) await swipeUp(page, 180, 420, 250);
    const tapped = await lineInTheMiddle(page);
    await page.getByText(tapped).tap();
    // An open keyboard makes the viewport this much smaller, because the viewport meta tag says resizes-content.
    await page.setViewportSize({ width: 360, height: 350 });
    const cursor = page.locator('.monaco-editor .cursor').first();
    await expect(cursor).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(tapped)).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('End');
    for (let i = 0; i < 12; i++) await page.keyboard.press('Enter', { delay: 30 });
    await page.keyboard.type('# note', { delay: 30 });
    await expect(page.locator('.view-line', { hasText: '# note' })).toBeInViewport({ ratio: 1 });
    await expect(cursor).toBeInViewport({ ratio: 1 });
    expect(await visibleEditorHeight(page)).toBeGreaterThan(100);
    await expect(page.locator('.monaco-editor .active-line-number')).toHaveText(String(lineNumberOf(tapped) + 12));
  });
});

test('the page asks for an open keyboard to make it smaller', async ({ page }) => {
  await page.goto('/stacks');
  await expect(page.locator('meta[name=viewport]')).toHaveAttribute('content', /interactive-widget=resizes-content/);
});

test('a file of 1,000 lines draws only the lines on the screen, and swiping reaches its end', async ({ page }) => {
  await openLongFileWithWarning(page, 1000);
  expect(await page.locator('.view-line').count()).toBeLessThan(100);
  const last = page.getByText('service999:');
  await expect.poll(async () => {
    await page.locator('.monaco-editor').first().evaluate((el) => {
      const box = el.closest('.phone\\:block');
      box?.scrollBy(0, box.scrollHeight);
    });
    return await last.count();
  }).toBe(1);
  await expect(last).toBeInViewport({ ratio: 1 });
});
