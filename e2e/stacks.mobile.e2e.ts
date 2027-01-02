import type { Locator, Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';
import { barButtons, boxes, deployTimes, openStackTab, phoneBar } from './stack-page';

const FILTERS = '[data-slot="toggle-group"]';
const TABS = '[data-slot="tabs"]';
const LONG_SECRET = 'AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET';
const VIEWER_COPY = 'Your role can view but not change things. Ask an operator or admin.';

const DRIFT = {
  items: [{ kind: 'content', host: 'nas01', stack: 'plex', repoComposeHash: 'a', agentComposeHash: 'b', latestDeployStatus: 'succeeded' }],
  summary: { total: 1, ghost: 0, untracked: 0, content: 1 },
  scanErrors: [],
  hostAnomalies: [],
};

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

for (const width of [375, 360, 320]) {
  test(`every line of buttons runs from edge to edge at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await openStackTab(page, 'monitoring', 'Containers');
    const [{ left, right }] = await boxes(page.locator(TABS));

    const bar = await boxes(phoneBar(page));
    expect(bar).toHaveLength(3);
    expect(new Set(bar.map((box) => box.top)).size).toBe(1);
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

for (const [name, viewport] of [['portrait', { width: 390, height: 844 }], ['landscape', { width: 640, height: 360 }]] as const) {
  test(`the file fills a phone in ${name}, and the page does not scroll`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await overrideServerFn(page, 'scanDrift', DRIFT);
    await page.goto('/stacks/plex');
    await page.locator('.view-line').first().waitFor();
    await expect(page.getByRole('button', { name: 'Adopt host version' })).toBeInViewport({ ratio: 1 });
    await expect(phoneBar(page).first()).toBeInViewport({ ratio: 1 });
    const scrolling = await page.evaluate(() => [...document.querySelectorAll('*:not(.monaco-editor *)')]
      .filter((el) => el.scrollHeight > el.clientHeight + 1 && ['auto', 'scroll'].includes(getComputedStyle(el).overflowY))
      .map((el) => el.outerHTML.slice(0, 150)));
    expect(scrolling).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBe(0);
  });
}

for (const viewport of [{ width: 568, height: 320 }, { width: 360, height: 380 }]) {
  test(`an open warning leaves room for the file at ${viewport.width} x ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await overrideServerFn(page, 'scanDrift', DRIFT);
    await page.goto('/stacks/plex');
    await page.locator('.view-line').first().waitFor();
    await expect(page.getByRole('button', { name: 'Minimize' })).toBeInViewport();
    await expect(phoneBar(page).first()).toBeInViewport({ ratio: 1 });
    expect((await boxes(page.locator('.monaco-editor').first()))[0].height).toBeGreaterThan(60);
  });
}

for (const viewport of [{ width: 320, height: 568 }, { width: 402, height: 752 }, { width: 768, height: 1024 }]) {
  test(`a message leaves the buttons free at ${viewport.width} px`, async ({ page }) => {
    await page.addInitScript(() => { Object.assign(globalThis, { __mockFailedDeployOutput: 'Bind for 0.0.0.0:3001 failed: port is already allocated' }); });
    await page.setViewportSize(viewport);
    await page.goto('/stacks/traefik');
    await page.getByRole('button', { name: 'Deploy', exact: true }).tap();
    const message = page.locator('[data-sonner-toast]');
    await expect(message).toBeVisible();
    const [{ top }] = await boxes(barButtons(page));
    await expect.poll(async () => top - (await boxes(message))[0].bottom).toBeGreaterThanOrEqual(8);
    expect(top - (await boxes(message))[0].bottom).toBeLessThan(32);
  });
}

for (const action of ['Teardown', 'Delete Stack']) {
  test(`a long message covers neither ${action} in the menu nor the buttons of its dialog`, async ({ page }) => {
    await page.addInitScript(() => { Object.assign(globalThis, { __mockFailedDeployOutput: 'Bind for 0.0.0.0:3001 failed: port is already allocated' }); });
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/stacks/traefik');
    await page.getByRole('button', { name: 'Deploy', exact: true }).tap();
    const message = page.locator('[data-sonner-toast]');
    await expect(message).toBeVisible();
    await page.getByRole('button', { name: 'More actions' }).tap();
    // The message goes away after 4 seconds. A longer wait would let a tap on a covered button succeed.
    await page.getByRole('button', { name: action }).tap({ timeout: 1000 });
    const cancel = page.getByRole('button', { name: 'Cancel' });
    await expect(message).toBeVisible();
    await cancel.tap({ timeout: 1000 });
    await expect(cancel).toBeHidden();
  });
}

test('a message stays at the bottom in landscape, where the buttons are at the top', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 360 });
  await page.goto('/stacks/traefik');
  await page.getByRole('button', { name: 'Deploy', exact: true }).tap();
  const message = page.locator('[data-sonner-toast]');
  await expect(message).toBeVisible();
  await expect.poll(async () => 360 - (await boxes(message))[0].bottom).toBe(24);
});

test('the page keeps clear of the notch and the home bar', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const [bar, title] = [phoneBar(page).first(), page.getByRole('heading', { name: 'plex' })];
  await page.setViewportSize({ width: 390, height: 844 });
  await overrideServerFn(page, 'getSession', { id: 7, email: 'admin@example.com', name: 'admin', role: 'admin' });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } });
  await page.goto('/stacks/plex');
  await expect(bar).toBeVisible();
  expect((await boxes(bar))[0].bottom).toBeLessThanOrEqual(844 - 34);
  await page.setViewportSize({ width: 844, height: 390 });
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: 47, right: 47, bottom: 21 } });
  await expect.poll(async () => (await boxes(title))[0].left).toBeGreaterThanOrEqual(47);
  const headerButtons = await boxes(page.locator('header button'));
  expect(headerButtons).toHaveLength(3);
  expect(Math.min(...headerButtons.map((box) => box.left))).toBeGreaterThanOrEqual(47);
  expect(Math.max(...headerButtons.map((box) => box.right))).toBeLessThanOrEqual(844 - 47);
});

for (const [width, navigation] of [[820, 'the menu button'], [896, 'tabs']] as const) {
  test(`the header fits with ${navigation} at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1180 });
    await overrideServerFn(page, 'getSession', { id: 7, email: 'admin@example.com', name: 'admin', role: 'admin' });
    await page.goto('/stacks/plex');
    await expect(page.getByRole('button', { name: 'Open navigation menu' })).toHaveCount(navigation === 'tabs' ? 0 : 1);
    await expect(page.locator('header button')).toHaveCount(navigation === 'tabs' ? 2 : 3);
    const [header] = await boxes(page.getByRole('navigation', { name: 'Main navigation' }));
    const buttons = await boxes(page.locator('header button'));
    expect(header.right).toBeLessThanOrEqual(width);
    expect(Math.max(...buttons.map((box) => box.right))).toBeLessThanOrEqual(header.right);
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
    const expectOff = async (button: Locator) => {
      await expect(button).toHaveAttribute('aria-disabled', 'true');
      await button.tap({ force: true });
      await expect(page.locator('[data-slot="tooltip-content"][data-open]')).toHaveText(VIEWER_COPY);
    };
    await expect(barButtons(page)).toHaveCount(2);
    for (const button of await barButtons(page).all()) await expectOff(button);
    await page.getByRole('button', { name: 'More actions' }).tap();
    await expectOff(page.getByRole('button', { name: 'Teardown' }));
    await expectOff(page.getByRole('button', { name: 'Delete Stack' }));
  });

  test('a minimized warning stays minimized after a reload', async ({ page }) => {
    await overrideServerFn(page, 'scanDrift', DRIFT);
    await page.goto('/stacks/plex');
    const adopt = page.getByRole('button', { name: 'Adopt host version' });
    await expect(adopt).toBeVisible();
    await page.getByRole('button', { name: 'Minimize' }).tap();
    await expect(adopt).toBeHidden();
    await page.reload();
    const toggle = page.getByRole('button', { name: /^Out of sync\. The compose file on nas01/ });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.tap();
    await expect(adopt).toBeVisible();
  });

  test('an open keyboard leaves the screen to the file and Save', async ({ page }) => {
    await page.goto('/stacks/plex');
    const editor = page.locator('.monaco-editor').first();
    await editor.locator('.view-line').nth(10).tap();
    await expect(editor.locator('.cursor')).toBeVisible();
    await page.setViewportSize({ width: 375, height: 460 });
    await expect(page.getByRole('tab', { name: 'Compose' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Deploy', exact: true })).toBeHidden();
    await page.keyboard.type('#');
    await expect(editor.locator('.cursor')).toBeInViewport({ ratio: 1 });
    expect((await boxes(editor))[0].bottom).toBeGreaterThan(440);
    await page.setViewportSize({ width: 812, height: 170 });
    await expect(page.getByRole('tab', { name: 'Compose' })).toBeHidden();
    await expect(editor.locator('.cursor')).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 375, height: 460 });
    const save = page.getByRole('button', { name: 'Save & Commit' });
    await save.tap();
    await expect(save).toBeDisabled();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.getByRole('tab', { name: 'Compose' })).toBeVisible();
  });
});
