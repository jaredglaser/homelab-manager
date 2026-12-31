import { functionIdFromUrl, resolveFunctionName } from '@/lib/mock/handlers/function-id';
import { test, expect, overrideServerFn, rejectServerFn } from './fixtures';
import { barButtons, boxes, deployTimes, isUncovered, lineInTheMiddle, lineNumberOf, openLongFileWithWarning, openStackTab } from './stack-page';

test('lists stacks grouped by host', async ({ page }) => {
  await page.goto('/stacks');
  await expect(page.getByText('Stacks Overview')).toBeVisible();
  // Two managed hosts from the mock stack inventory.
  await expect(page.getByText('nas01').first()).toBeVisible();
  await expect(page.getByText('server02').first()).toBeVisible();
});

test('shows the empty state when no stacks exist', async ({ page }) => {
  // Reshape the stack list to empty; the default mock has several.
  await overrideServerFn(page, 'listStacks', []);
  await page.goto('/stacks');
  await expect(page.getByText(/No stacks yet/i)).toBeVisible();
  await expect(page.getByText('nas01')).toHaveCount(0);
});

test('opens a stack to its detail view', async ({ page }) => {
  // The dynamic stack route drives getStackDetail + getDeployHistory against the
  // mock backend; the overview only renders per-host summaries, so the detail
  // view is reached by its own route (also how the side-nav stack links land).
  await page.goto('/stacks/traefik');

  await expect(page.getByRole('heading', { name: 'traefik' })).toBeVisible();
  // The detail view exposes the compose/secrets/containers/deploys panels.
  await expect(page.getByRole('tab', { name: 'Compose' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Secrets' })).toBeVisible();
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
});

test('hovering over the dot of a container shows its state', async ({ page }) => {
  await openStackTab(page, 'plex', 'Containers');
  await page.getByRole('img', { name: 'status: running' }).hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText('running');
});

test('on a wide screen the bar, a container and a deploy each keep to one line', async ({ page }) => {
  const times = await deployTimes(page);
  expect(times.length).toBeGreaterThan(2);
  expect(new Set(times.map((time) => time.right)).size).toBe(1);

  await page.getByRole('tab', { name: 'Containers' }).click();
  const [name] = await boxes(page.getByText('plex', { exact: true }).last());
  const [start] = await boxes(page.getByRole('button', { name: 'Start plex' }));
  expect(start.top).toBeLessThan(name.top);
  expect(start.bottom).toBeGreaterThan(name.bottom);

  const bar = await boxes(barButtons(page));
  expect(new Set(bar.map((box) => box.top)).size).toBe(1);
  expect(1280 - bar[3].right).toBe(bar[0].left);
});

test('at 768 px the ports wrap before the image or the name of a container is cut away', async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 720 });
  await openStackTab(page, 'plex', 'Containers');
  const image = page.getByText('plexinc/pms-docker:latest');
  await image.evaluate((el) => { el.textContent = 'registry.example.com/a-long-image-name/'.repeat(3); });
  await page.getByText('32400->32400/tcp').evaluate((el) => { el.after(el.cloneNode(true), el.cloneNode(true), el.cloneNode(true)); });
  const name = await page.getByText('plex', { exact: true }).last().elementHandle();
  const missing = await name.evaluate((el) => {
    el.textContent = 'a-container-name-of-forty-characters-abc';
    const text = document.createRange();
    text.selectNodeContents(el);
    return text.getBoundingClientRect().width - el.getBoundingClientRect().width;
  });
  expect(missing).toBeLessThan(0.05);
  await name.evaluate((el) => { el.textContent = 'a-very-long-name-'.repeat(8); });
  expect((await boxes(page.getByText('registry.example.com')))[0].width).toBeGreaterThanOrEqual(48);
});

test('a teardown starts only after its dialog is confirmed', async ({ page }) => {
  let started = 0;
  page.on('request', (request) => {
    if (resolveFunctionName(functionIdFromUrl(request.url()) ?? '') === 'triggerDeploy') started++;
  });
  await page.goto('/stacks/traefik');
  const teardown = page.getByRole('button', { name: 'Teardown', exact: true });
  const dialog = page.getByRole('alertdialog', { name: 'Tear down traefik?', exact: true });

  await teardown.click();
  await expect(dialog.getByText('This stops and removes the containers of this stack on nas01. The compose file, the secrets and named volumes stay. Deploy brings the stack back.', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await teardown.click();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(started).toBe(0);

  await teardown.click();
  await dialog.getByRole('button', { name: 'Teardown', exact: true }).click();
  await expect(page.locator('[data-sonner-toast]')).toHaveText('Teardown of nas01/traefik succeeded');
  expect(started).toBe(1);
});

test.describe('while the stacks repository is not in its folder', () => {
  const REFUSED =
    'The stacks repository is not in its folder, so nothing was changed. Check that its storage is mounted, restart the web container, then try again.';
  const refusal = { code: 'stacks_repository_missing', field: null, message: REFUSED } as const;

  for (const { path, fn, back } of [
    { path: '/stacks', fn: 'listStacks', back: 'Stacks Overview' },
    { path: '/stacks/traefik', fn: 'getStackDetail', back: 'Compose' },
  ]) {
    test(`${path} says so, and Check again brings the page back`, async ({ page }) => {
      await rejectServerFn(page, fn, refusal);
      await page.goto(path);

      const message = page.getByRole('alert').filter({ hasText: 'stacks repository' });
      await expect(message).toHaveText(
        'The stacks repository is not in its folder. Check that its storage is mounted, restart the web container, then press Check again. If you removed, replaced or restored the repository, follow "Start over" in the guide.',
      );
      await expect(message.getByRole('link', { name: 'Start over' })).toHaveAttribute('href', /self-hosting\/README\.md#start-over$/);
      await expect(page.getByRole('button', { name: /New Stack|Adopt|Teardown/i })).toHaveCount(0);

      await page.evaluate(() => {
        (window as typeof window & { __mockServerFnRejections?: unknown }).__mockServerFnRejections = {};
      });
      await page.getByRole('button', { name: 'Check again' }).click();
      await expect(page.getByText(back, { exact: true }).first()).toBeVisible();
      await expect(message).toHaveCount(0);
    });
  }

  test('an open stack page stays, with the message once above it', async ({ page }) => {
    await page.goto('/stacks/traefik');
    await expect(page.getByRole('tab', { name: 'Compose' })).toBeVisible();

    await page.evaluate((rejection) => {
      (window as typeof window & { __mockServerFnRejections?: unknown }).__mockServerFnRejections = {
        listStacks: rejection,
        getStackDetail: rejection,
      };
      window.dispatchEvent(new Event('visibilitychange'));
    }, refusal);
    await expect(page.getByRole('alert').filter({ hasText: 'stacks repository' })).toHaveCount(1);
    await expect(page.getByRole('tab', { name: 'Compose' })).toBeVisible();
  });

  test('an action on an open page says that nothing was changed', async ({ page }) => {
    await rejectServerFn(page, 'triggerDeploy', refusal);
    await page.goto('/stacks/traefik');
    await page.getByRole('button', { name: 'Deploy', exact: true }).click();
    await expect(page.locator('[data-sonner-toast]')).toHaveText(REFUSED);
  });
});

for (const viewport of [{ width: 1000, height: 450 }, { width: 500, height: 800 }]) {
  test(`a mouse click in a ${viewport.width} x ${viewport.height} window puts the cursor on the clicked line and leaves the page where it is`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openLongFileWithWarning(page);
    await page.getByText('docker-compose.yml').hover();
    await page.mouse.wheel(0, 900);
    await expect(page.getByText('service1:')).toHaveCount(0);
    const clicked = await lineInTheMiddle(page);
    const line = page.getByText(clicked);
    const before = await boxes(line);
    await line.click();
    await expect(page.locator('.monaco-editor .active-line-number')).toHaveText(String(lineNumberOf(clicked)));
    expect(await boxes(line)).toEqual(before);
  });
}

for (const { width, height, withKeyboard } of [{ width: 1024, height: 768, withKeyboard: 400 }, { width: 1280, height: 800, withKeyboard: 430 }]) {
  test(`the clicked line stays visible when the keyboard of a ${width} x ${height} tablet opens and closes`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openLongFileWithWarning(page);
    await page.locator('.monaco-editor').first().hover();
    await expect(async () => {
      await page.mouse.wheel(0, 900);
      await expect(page.getByText('service9:')).toHaveCount(0, { timeout: 100 });
    }).toPass();
    const clicked = await lineInTheMiddle(page);
    await page.getByText(clicked).click();
    for (const newHeight of [withKeyboard, height]) {
      await page.setViewportSize({ width, height: newHeight });
      await lineInTheMiddle(page);
      expect(await isUncovered(page.getByText(clicked))).toBe(true);
      await expect(page.locator('.monaco-editor .active-line-number')).toHaveText(String(lineNumberOf(clicked)));
    }
  });
}
