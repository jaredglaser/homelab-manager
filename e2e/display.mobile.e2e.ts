import { test, expect, zfsCharts } from './fixtures';

type Labels = { text: string; left: number; right: number; width: number }[];
type LabelWindow = Window & { timeLabels: Map<HTMLCanvasElement, Labels> };

test('the live chart times are whole and apart at 375px in the 12 hour setting', async ({ page }) => {
  const start = new Date(2026, 0, 15, 23, 25, 0).getTime();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.clock.setSystemTime(start);
  await page.addInitScript(() => {
    localStorage.setItem('homelab-demo-settings', JSON.stringify({ 'general/use12HourTime': 'true' }));
    const frames = ((window as unknown as LabelWindow).timeLabels = new Map<HTMLCanvasElement, Labels>());
    const fillText = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'fillText')!
      .value as CanvasRenderingContext2D['fillText'];
    // A repaint is synchronous, so the labels drawn before the next microtask are one frame.
    let painting = new Set<HTMLCanvasElement>();
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      const { actualBoundingBoxLeft, actualBoundingBoxRight } = this.measureText(text);
      const { a, e } = this.getTransform();
      const css = (at: number) => ((a * at + e) * this.canvas.clientWidth) / this.canvas.width;
      if (text.includes(':')) {
        if (!painting.has(this.canvas)) {
          if (painting.size === 0) queueMicrotask(() => (painting = new Set()));
          painting.add(this.canvas);
          frames.set(this.canvas, []);
        }
        const left = css(x - actualBoundingBoxLeft);
        frames.get(this.canvas)!.push({ text, left, right: css(x + actualBoundingBoxRight), width: this.canvas.clientWidth });
      }
      fillText.call(this, text, x, y, maxWidth);
    };
  });
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();

  // The axis scrolls, so step the clock to move the labels across the edges.
  for (let second = 0; second < 30; second += 3) {
    await page.clock.setSystemTime(start + second * 1000);
    await expect(async () => {
      const charts = await page.evaluate(() => [...(window as unknown as LabelWindow).timeLabels.values()]);
      expect(charts.length).toBeGreaterThanOrEqual(1);
      for (const labels of charts) {
        expect(labels.length).toBeGreaterThanOrEqual(2);
        let previousRight = 0;
        for (const { text, left, right, width } of labels.sort((x, y) => x.left - y.left)) {
          expect(text).toMatch(/^11:\d\d:\d\d\sPM$/);
          expect(left, `${text} overlaps or is cut on the left`).toBeGreaterThanOrEqual(previousRight);
          expect(right, `${text} is cut on the right`).toBeLessThanOrEqual(width);
          previousRight = right;
        }
      }
    }).toPass({ timeout: 2000 });
  }
});

test('the last table row can be scrolled into view while the browser bar shows', async ({ page }) => {
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  const table = page.locator('[class*="page-content"] div.overflow-y-auto').first();
  await expect
    .poll(() =>
      // Headless Chromium has no browser bar, so `vh` is redefined as a phone defines it while the bar shows.
      // Redefined in the same task as the measurement, because a stylesheet that loads late brings `100vh` back.
      table.evaluate((el) => {
        const redefine = (rules: CSSRuleList) => {
          for (const rule of rules) {
            if (rule instanceof CSSStyleRule && rule.style.height === '100vh') rule.style.height = 'calc(100dvh + 80px)';
            if ('cssRules' in rule) redefine(rule.cssRules as CSSRuleList);
          }
        };
        for (const sheet of document.styleSheets) redefine(sheet.cssRules);
        el.scrollTop = el.scrollHeight;
        const lastRow = el.lastElementChild!.lastElementChild!;
        return el.scrollHeight > el.clientHeight ? lastRow.getBoundingClientRect().bottom - window.innerHeight : Infinity;
      }),
    )
    .toBeLessThanOrEqual(0);
});

test('the ZFS pools show on a phone, and the page scrolls on to the last chart', async ({ page }) => {
  await page.goto('/zfs');
  await expect(page.getByText('Pool I/O Speed')).toBeVisible();

  const pool = page.locator('[role="button"]').filter({ hasText: /^application/ }).first();
  await expect(pool).toBeInViewport({ ratio: 1 });

  const lastChart = zfsCharts(page).last();
  await lastChart.scrollIntoViewIfNeeded();
  await expect(lastChart).toBeInViewport({ ratio: 1 });
  await expect(page.getByText('Pool I/O Speed')).not.toBeInViewport();
});

test('a finger scrolls the ZFS charts inside their part on a tablet', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.addInitScript(() => {
    (window as unknown as { __mockZfsPoolCount: number }).__mockZfsPoolCount = 7;
  });
  await page.goto('/zfs');
  await expect(zfsCharts(page)).toHaveCount(7);

  const client = await page.context().newCDPSession(page);
  const { x, y } = (await page.locator('#zfs-charts').boundingBox())!;
  const touch = (type: 'touchStart' | 'touchMove', by: number) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: x + 200, y: y + 250 - by }] });
  await touch('touchStart', 0);
  for (let by = 20; by <= 200; by += 20) await touch('touchMove', by);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  await expect.poll(() => page.locator('#zfs-charts > div').evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
});

test('a finger that slides along a chart and off its top holds the last point', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  const chart = page.locator('.echarts-for-react').first();
  await expect(chart.locator('canvas').first()).toBeVisible();
  await chart.scrollIntoViewIfNeeded();
  const client = await page.context().newCDPSession(page);
  const { x, y, width, height } = (await chart.boundingBox())!;
  const touch = (type: 'touchStart' | 'touchMove', atX: number, atY: number) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x: x + atX, y: y + atY }] });
  await touch('touchStart', width * 0.85, height * 0.5);
  for (let by = 10; by <= 80; by += 10) await touch('touchMove', width * 0.85 - by, height * 0.5);
  for (let by = 20; by <= 120; by += 20) await touch('touchMove', width * 0.85 - 80, height * 0.5 - by);
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const tooltip = chart.getByText(/\d+:\d+:\d+.*CPU: [\d.]+%/);
  const held = await tooltip.innerText();
  const left = (await tooltip.boundingBox())!.x;
  await expect.poll(async () => (await tooltip.boundingBox())!.x).toBeLessThan(left - 5);
  await expect(tooltip).toHaveText(held, { useInnerText: true });
});

test('the tooltip of a tapped point stays inside a low chart', async ({ page }) => {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  const chart = page.locator('.echarts-for-react').first();
  const tooltip = chart.getByText(/\d+:\d+:\d+.*CPU: [\d.]+%/);
  await expect(async () => {
    await chart.tap({ position: { x: 100, y: 60 } });
    await expect(tooltip).toBeVisible({ timeout: 500 });
  }).toPass();

  // In the middle there is room for the tooltip neither above nor below the finger.
  const { y, height } = (await chart.boundingBox())!;
  const x = [160, 220, 280];
  for (const [i, part] of [0.45, 0.5, 0.55].entries()) {
    await chart.tap({ position: { x: x[i], y: height * part } });
    const box = (await tooltip.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(y);
    expect(box.y + box.height).toBeLessThanOrEqual(y + height);
  }
});
