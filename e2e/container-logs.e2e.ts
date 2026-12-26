import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { DOCKER_ENTITIES } from '@/lib/mock/entities';
import { logsTopic, type MuxEventKind } from '@/lib/mux/protocol';

const container = DOCKER_ENTITIES.find((entity) => entity.containerName === 'nginx-proxy');
if (!container) throw new Error('nginx-proxy is not a mock container');
const TOPIC = logsTopic(container.host, container.containerId);

const MESSAGE = 'The agent could not read these logs from Docker, retrying in the background';

type MockFrameKind = Exclude<MuxEventKind, 'dropped'>;

type MockWindow = Window & {
  __mockMuxTopicErrors?: string[];
  __mockMux: { emit(topic: string, kind: MockFrameKind, payload: unknown): void; close(): void };
};

async function openLogs(page: Page) {
  await page.addInitScript((topic) => {
    (window as unknown as MockWindow).__mockMuxTopicErrors = [topic];
  }, TOPIC);
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  await page.getByRole('button', { name: 'Logs', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  return { dialog, rows: dialog.locator('.xterm-rows > div'), strip: dialog.getByRole('alert') };
}

async function send(page: Page, kind: MockFrameKind, payload: unknown = {}): Promise<void> {
  await page.evaluate(([topic, name, body]) => {
    (window as unknown as MockWindow).__mockMux.emit(topic, name, body);
  }, [TOPIC, kind, payload] as const);
}

async function sendLines(page: Page, prefix: string, count: number): Promise<void> {
  await send(page, 'backlog_start');
  await send(page, 'data', { lines: Array.from({ length: count }, (_, i) => ({ text: `${prefix} ${i}`, stream: 'stdout' })) });
  await send(page, 'backlog_done');
}

/** Reads the first frame that has the message, because the later fit of a resize would hide a missing one. */
async function rowBehindFirstFrame(page: Page, error: { message: string; gone: boolean }): Promise<boolean> {
  return await page.evaluate(([topic, payload]) => new Promise<boolean>((resolve) => {
    const check = () => {
      const dialog = document.querySelector('[role=dialog]');
      const strip = dialog?.querySelector('[role=alert]');
      const lastRow = dialog?.querySelector('.xterm-rows > div:last-child');
      if (strip && lastRow) resolve(lastRow.getBoundingClientRect().bottom > strip.getBoundingClientRect().top);
      else requestAnimationFrame(check);
    };
    (window as unknown as MockWindow).__mockMux.emit(topic, 'error', payload);
    requestAnimationFrame(check);
  }), [TOPIC, error] as const);
}

async function expectNoRowBehind(rows: Locator, strip: Locator): Promise<void> {
  const last = await rows.last().boundingBox();
  const message = await strip.boundingBox();
  if (!last || !message) throw new Error('the log or the message is not on screen');
  expect(last.y + last.height).toBeLessThanOrEqual(message.y);
}

/** Call it once the row count has changed: xterm draws the first line wrong while it resizes and corrects it before the paint. */
async function firstPaintedLine(rows: Locator): Promise<string> {
  return await rows.first().evaluate((row: HTMLElement) => new Promise<string>((resolve) => {
    requestAnimationFrame(() => resolve(row.innerText));
  }));
}

for (const width of [1280, 375]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test('shows each message in a row below the log and never in it', async ({ page }) => {
      const { rows, strip } = await openLogs(page);
      await expect(strip).toHaveText('Mock stream failure');

      await sendLines(page, 'line', 300);
      await expect(strip).toHaveCount(0);
      await expect(rows.filter({ hasText: 'line 299' })).toBeVisible();
      const fullHeight = await rows.count();

      expect(await rowBehindFirstFrame(page, { message: MESSAGE, gone: false })).toBe(false);
      await expect(strip).toHaveText(MESSAGE);
      expect(await rows.count()).toBeLessThan(fullHeight);
      await expect(rows.filter({ hasText: MESSAGE })).toHaveCount(0);

      await expect(rows.filter({ hasText: 'line 299' })).toBeVisible();
      await expectNoRowBehind(rows, strip);

      await send(page, 'data', { text: 'line 300', stream: 'stdout' });
      await expect(strip).toHaveCount(0);
      await expect.poll(() => rows.count()).toBe(fullHeight);
      await expect(rows.filter({ hasText: 'line 300' })).toBeVisible();
    });

    test('keeps the place of a view that is scrolled up when a message comes and goes', async ({ page }) => {
      const { dialog, rows, strip } = await openLogs(page);
      await sendLines(page, 'line', 300);
      await expect(rows.filter({ hasText: 'line 299' })).toBeVisible();
      const fullHeight = await rows.count();

      await dialog.locator('.xterm-screen').hover();
      await page.mouse.wheel(0, -1000);
      await expect(rows.filter({ hasText: 'line 299' })).toHaveCount(0);
      const top = await firstPaintedLine(rows);

      await send(page, 'error', { message: MESSAGE, gone: false });
      await expect.poll(() => rows.count()).toBeLessThan(fullHeight);
      expect(await firstPaintedLine(rows)).toBe(top);
      await expectNoRowBehind(rows, strip);

      await send(page, 'data', { text: 'line 300', stream: 'stdout' });
      await expect(strip).toHaveCount(0);
      await expect.poll(() => rows.count()).toBe(fullHeight);
      expect(await firstPaintedLine(rows)).toBe(top);
    });

    test('shows a lost connection below the lines until the logs are back', async ({ page }) => {
      const { rows, strip } = await openLogs(page);
      await sendLines(page, 'before', 5);
      await page.evaluate(() => (window as unknown as MockWindow).__mockMux.close());

      await expect(strip).toHaveText('Connection lost');
      await expect(rows.filter({ hasText: 'before 4' })).toBeVisible();

      await expect(strip).toHaveText('Mock stream failure');
      await sendLines(page, 'after', 5);
      await expect(strip).toHaveCount(0);
      await expect(rows.filter({ hasText: 'after 4' })).toBeVisible();
      await expect(rows.filter({ hasText: 'before' })).toHaveCount(0);
    });
  });
}
