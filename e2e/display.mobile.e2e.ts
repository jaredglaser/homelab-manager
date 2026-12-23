import type { Page } from '@playwright/test';

import { test, expect } from './fixtures';

interface Label {
  text: string;
  left: number;
  right: number;
  canvasWidth: number;
}

async function recordTimeLabels(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const frames = new Map<HTMLCanvasElement, Label[]>();
    const w = window as typeof window & { __timeLabels: () => Label[][] };
    w.__timeLabels = () => [...frames].filter(([canvas]) => canvas.isConnected).map(([, labels]) => labels);

    const fillText = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'fillText')!
      .value as CanvasRenderingContext2D['fillText'];
    // A repaint is synchronous, so the labels drawn before the next microtask are one frame.
    let painting = new Set<HTMLCanvasElement>();
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, maxWidth) {
      if (/\d:\d\d/.test(text)) {
        const { width } = this.measureText(text);
        const anchor = { center: width / 2, right: width, end: width, left: 0, start: 0 }[this.textAlign];
        const matrix = this.getTransform();
        const scale = this.canvas.clientWidth / this.canvas.width;
        const left = (matrix.a * (x - anchor) + matrix.e) * scale;
        if (!painting.has(this.canvas)) {
          if (painting.size === 0) queueMicrotask(() => (painting = new Set()));
          painting.add(this.canvas);
          frames.set(this.canvas, []);
        }
        const labels = frames.get(this.canvas)!;
        labels.push({ text, left, right: left + width * matrix.a * scale, canvasWidth: this.canvas.clientWidth });
      }
      fillText.call(this, text, x, y, maxWidth);
    };
  });
}

for (const { setting, use12HourTime, format } of [
  { setting: '12 hour', use12HourTime: 'true', format: /^11:\d\d:\d\d\sPM$/ },
  { setting: '24 hour', use12HourTime: 'false', format: /^23:\d\d:\d\d$/ },
]) {
  test(`the live chart times are whole and apart at 375px in the ${setting} setting`, async ({ page }) => {
    const start = new Date(2026, 0, 15, 23, 25, 0).getTime();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.clock.setSystemTime(start);
    await page.addInitScript((value) => {
      localStorage.setItem('homelab-demo-settings', JSON.stringify({ 'general/use12HourTime': value }));
    }, use12HourTime);
    await recordTimeLabels(page);
    await page.goto('/docker');
    await page.getByText('nginx-proxy').first().click();

    const read = () => page.evaluate(() => (window as typeof window & { __timeLabels: () => Label[][] }).__timeLabels());

    // The axis scrolls, so step the clock to move the labels across the edges.
    for (let second = 0; second < 30; second += 3) {
      await page.clock.setSystemTime(start + second * 1000);
      await expect(async () => {
        const charts = await read();
        expect(charts.length).toBeGreaterThanOrEqual(1);
        for (const chart of charts) {
          const labels = chart.sort((a, b) => a.left - b.left);
          expect(labels.length).toBeGreaterThanOrEqual(2);
          for (const [i, label] of labels.entries()) {
            expect(label.text).toMatch(format);
            expect(label.left, `${label.text} is cut on the left`).toBeGreaterThanOrEqual(0);
            expect(label.right, `${label.text} is cut on the right`).toBeLessThanOrEqual(label.canvasWidth);
            if (i > 0) expect(label.left, `${label.text} overlaps`).toBeGreaterThan(labels[i - 1].right);
          }
        }
      }).toPass({ timeout: 2000 });
    }
  });
}

// Headless Chromium has no browser bar, so `vh` is redefined as a phone defines it while the bar shows.
async function showBrowserBar(page: Page, barHeight: number): Promise<void> {
  await page.evaluate((bar) => {
    const redefine = (rules: CSSRuleList) => {
      for (const rule of rules) {
        if (rule instanceof CSSStyleRule) {
          for (const property of ['height', 'min-height', 'max-height']) {
            if (rule.style.getPropertyValue(property) === '100vh') {
              rule.style.setProperty(property, `calc(100dvh + ${bar}px)`);
            }
          }
        }
        if ('cssRules' in rule) redefine(rule.cssRules as CSSRuleList);
      }
    };
    for (const sheet of document.styleSheets) redefine(sheet.cssRules);
  }, barHeight);
}

test('the last table row can be scrolled into view while the browser bar shows', async ({ page }) => {
  await page.goto('/docker');
  await expect(page.getByText('nginx-proxy').first()).toBeVisible();
  await page.addStyleTag({ content: '#bar-probe { position: fixed; visibility: hidden; height: 100vh }' });
  await page.evaluate(() => document.body.appendChild(Object.assign(document.createElement('div'), { id: 'bar-probe' })));
  await showBrowserBar(page, 80);
  const visible = await page.evaluate(() => window.innerHeight);
  expect(await page.locator('#bar-probe').evaluate((el) => el.clientHeight)).toBe(visible + 80);

  const table = page.locator('[class*="page-content"] div.overflow-y-auto').first();
  await expect
    .poll(() =>
      table.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        const lastRow = el.lastElementChild!.lastElementChild!;
        return el.scrollHeight > el.clientHeight ? lastRow.getBoundingClientRect().bottom : Infinity;
      }),
    )
    .toBeLessThanOrEqual(visible);
});
