import { test, expect, expectLiveTextUpdate, rejectServerFn } from './fixtures';

test('renders the host/container table with a status summary', async ({ page }) => {
  await page.goto('/docker');

  // Summary chips are derived from the mocked inventory state machine.
  await expect(page.getByText(/running/).first()).toBeVisible();
  await expect(page.getByText(/hosts/).first()).toBeVisible();

  // Hosts and their containers (mock entities).
  await expect(page.getByText('192.168.1.10').first()).toBeVisible();
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await expect(page.getByText('plex').first()).toBeVisible();
});

test('streams live stats that change over time', async ({ page }) => {
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();

  await expectLiveTextUpdate(page.locator('[data-host-id="192.168.1.10"]'));
});

test('a running container offers an enabled stop control', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();

  const stop = page.getByRole('button', { name: 'Stop container', disabled: false });
  await expect(stop).toHaveCount(1);
  await expect(stop).toBeVisible();
});

test('the chart tooltip stays open and up to date while new values arrive', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  const chart = page.locator('.echarts-for-react').first();
  await expect(chart.locator('canvas')).toBeVisible();
  const tooltip = chart.getByText(/\d+:\d+:\d+.*CPU: [\d.]+%/);
  await expect(async () => {
    await chart.hover();
    await expect(tooltip).toBeVisible({ timeout: 500 });
  }).toPass();

  // The pointer rests from here on. Each new time comes from a redraw with a new value.
  for (let redraw = 0; redraw < 2; redraw++) {
    const before = await tooltip.innerText();
    await expect(tooltip).not.toHaveText(before, { useInnerText: true });
    await expect(tooltip).toBeVisible();
  }
});

test('a click on the chart holds its point, and Escape lets go', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  const chart = page.locator('.echarts-for-react').first();
  const tooltip = chart.getByText(/\d+:\d+:\d+.*CPU: [\d.]+%/);
  await expect(async () => {
    await chart.click({ position: { x: 350, y: 60 } });
    await expect(tooltip).toBeVisible({ timeout: 500 });
  }).toPass();
  await page.mouse.move(0, 0);

  const held = await tooltip.innerText();
  const left = (await tooltip.boundingBox())!.x;
  await expect.poll(async () => (await tooltip.boundingBox())!.x).toBeLessThan(left - 5);
  await expect(tooltip).toHaveText(held, { useInnerText: true });

  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
});

test('Escape lets go of a point in the history charts before it closes their window', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  await page.getByRole('button', { name: 'History' }).first().click();
  const chart = page.getByRole('dialog').locator('.echarts-for-react').first();
  const tooltip = chart.getByText(/\d+:\d+:\d+.*%/);
  await expect(async () => {
    await chart.click({ position: { x: 300, y: 80 } });
    await expect(tooltip).toBeVisible({ timeout: 500 });
  }).toPass();

  await page.mouse.move(0, 0);
  await expect(tooltip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('Escape closes a window in front of a chart that holds a point', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  const chart = page.locator('.echarts-for-react').first();
  const tooltip = chart.getByText(/\d+:\d+:\d+.*CPU: [\d.]+%/);
  await expect(async () => {
    await chart.click({ position: { x: 500, y: 60 } });
    await expect(tooltip).toBeVisible({ timeout: 500 });
  }).toPass();
  // The keyboard opens the window, because a click on the button lets go of the point.
  await page.getByRole('button', { name: 'History' }).first().press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(tooltip).toBeVisible();
});

test('the icon picker grid is a bounded scroll viewport', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  await page.getByRole('button', { name: 'Icon', exact: true }).first().click();

  const grid = page.locator('[data-slot="dialog-content"] .themed-scrollbar');
  await expect(grid).toBeVisible();

  const measure = () =>
    grid.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      cells: el.querySelectorAll('button').length,
    }));
  // The virtualizer settles over a frame after the dialog mounts; the final
  // failed assertion is the evidence when the grid never bounds.
  await expect(async () => {
    const { clientHeight, scrollHeight, cells } = await measure();
    expect(clientHeight, 'grid viewport must be bounded').toBeLessThan(610);
    expect(scrollHeight, 'grid list content must be present').toBeGreaterThan(30000);
    expect(cells, 'virtualizer must not mount every icon cell').toBeLessThan(100);
  }).toPass();
});

test('the icon picker keeps its footer visible on short viewports', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 500 });
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  await page.getByRole('button', { name: 'Icon', exact: true }).first().click();

  await expect(page.getByRole('button', { name: 'Apply' })).toBeVisible();
});

test('shows the containers when their icons cannot be loaded', async ({ page }) => {
  await rejectServerFn(page, 'getDockerEntityIcons', { code: 'database_away', field: null, message: 'away' });
  await page.goto('/docker');
  await expect(page.locator('[data-host-id]').first()).toBeVisible();
  await expect(page.getByText('Something went wrong')).toHaveCount(0);
});
