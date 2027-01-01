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
  for (let i = 0; i < count; i++) await send(page, 'data', { text: `${prefix} ${i}`, stream: 'stdout' });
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

test('the scrollbar shows the place in the log and moves it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { dialog, rows } = await openLogs(page);
  const track = dialog.getByTestId('terminal-scrollbar');
  const thumb = track.locator('> div');
  const measure = async () => {
    const trackBox = await track.boundingBox();
    const thumbBox = await thumb.boundingBox();
    const logBox = await dialog.locator('.xterm').boundingBox();
    if (!trackBox || !thumbBox || !logBox) throw new Error('the scrollbar is not on screen');
    const above = thumbBox.y - trackBox.y;
    return {
      x: thumbBox.x + thumbBox.width / 2,
      y: thumbBox.y + thumbBox.height / 2,
      above,
      below: logBox.height - above - thumbBox.height,
      height: thumbBox.height,
      share: thumbBox.height / logBox.height,
    };
  };
  const expectAtBottom = () => expect.poll(async () => Math.abs((await measure()).below)).toBeLessThan(1);

  await sendLines(page, 'line', 5);
  await expect(rows.filter({ hasText: 'line 4' })).toBeVisible();
  await expect(thumb).toHaveCount(0);

  await sendLines(page, 'line', 100);
  await expect(rows.filter({ hasText: 'line 99' })).toBeVisible();
  await expectAtBottom();
  const hundredLines = await measure();
  expect(hundredLines.share).toBeCloseTo(await rows.count() / 101, 2);

  for (let i = 100; i < 200; i++) await send(page, 'data', { text: `line ${i}`, stream: 'stdout' });
  await expect(rows.filter({ hasText: 'line 199' })).toBeVisible();
  await expect.poll(async () => (await measure()).height).toBeLessThan(hundredLines.height * 0.7);
  await expectAtBottom();

  const followed = await measure();
  await dialog.locator('.xterm-screen').hover();
  await page.mouse.wheel(0, -1000);
  await expect(rows.filter({ hasText: 'line 199' })).toHaveCount(0);
  await expect.poll(async () => (await measure()).above).toBeLessThan(followed.above - 5);

  const scrolledUp = await firstPaintedLine(rows);
  for (let i = 200; i < 230; i++) await send(page, 'data', { text: `line ${i}`, stream: 'stdout' });
  await expect.poll(async () => (await measure()).height).toBeLessThan(followed.height);
  expect(await firstPaintedLine(rows)).toBe(scrolledUp);

  const beforeDrag = await measure();
  await page.mouse.move(beforeDrag.x, beforeDrag.y);
  await page.mouse.down();
  await page.mouse.move(beforeDrag.x, 0, { steps: 5 });
  await expect(rows.first()).toHaveText('line 0');
  await expect.poll(async () => (await measure()).above).toBeLessThan(1);
  await page.mouse.move(beforeDrag.x, 800, { steps: 5 });
  await page.mouse.up();
  await expect(rows.filter({ hasText: 'line 229' })).toBeVisible();
  await expectAtBottom();

  const rowsBefore = await rows.count();
  const tall = await measure();
  await page.setViewportSize({ width: 1280, height: 500 });
  await expect.poll(() => rows.count()).toBeLessThan(rowsBefore);
  await expect.poll(async () => (await measure()).height).toBeLessThan(tall.height);
  await expectAtBottom();
});

const isWhole = (rows: Locator) => rows.filter({ hasText: /^begin .* end$/ });

/** Scrolls the log or the terminal 400 px sideways and measures how far its scrollbar is from the right edge of the window. */
async function scrollbarGapSideways(dialog: Locator): Promise<number> {
  const scroller = dialog.locator('.xterm').filter({ visible: true }).locator('..');
  expect(await scroller.evaluate((element) => {
    element.scrollLeft = 400;
    return element.scrollLeft;
  })).toBe(400);
  const thumb = await dialog.getByTestId('terminal-scrollbar').locator('> div').filter({ visible: true }).boundingBox();
  const edge = await dialog.boundingBox();
  if (!thumb || !edge) throw new Error('the scrollbar is not on screen');
  return Math.abs(edge.x + edge.width - thumb.x - thumb.width);
}

test('a long new line of a log stays in one row, and the scrollbar stays at the edge', async ({ page }) => {
  const { dialog, rows } = await openLogs(page);
  await sendLines(page, 'line', 100);
  await expect(rows.filter({ hasText: 'line 99' })).toBeVisible();
  await send(page, 'data', { text: `begin ${'x'.repeat(1800)} end`, stream: 'stdout' });
  await expect(isWhole(rows)).toHaveCount(1);
  expect(await scrollbarGapSideways(dialog)).toBeLessThan(2);
});

test('a long new line in the terminal stays in one row, and the scrollbar stays at the edge', async ({ page }) => {
  await page.routeWebSocket(/\/api\/docker-exec\//, (socket) => {
    socket.send(Buffer.from(Array.from({ length: 100 }, (_, i) => `row ${i}\r\n`).join('') + '$ '));
    socket.onMessage((text) => {
      if (!String(text).startsWith('{')) socket.send(Buffer.from(`\r\nbegin ${'x'.repeat(1300)} end\r\n$ `));
    });
  });
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().click();
  await page.getByRole('button', { name: 'Terminal', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  const rows = dialog.locator('.xterm-rows > div').filter({ visible: true });
  await expect(rows.filter({ hasText: 'row 99' })).toBeVisible();
  await dialog.locator('.xterm-screen').filter({ visible: true }).click();
  await page.keyboard.press('Enter');
  await expect(isWhole(rows)).toHaveCount(1);
  expect(await scrollbarGapSideways(dialog)).toBeLessThan(2);
});

test('the last character of a row at the widest width can be scrolled into view', async ({ page }) => {
  const { dialog, rows } = await openLogs(page);
  await send(page, 'data', { text: 'x'.repeat(5000), stream: 'stdout' });
  await expect(rows.filter({ hasText: /^x{2000}$/ })).toHaveCount(2);
  const pastEdge = await dialog.locator('.xterm').filter({ visible: true }).evaluate((terminal) => {
    const scroller = terminal.parentElement as HTMLElement;
    scroller.scrollLeft = scroller.scrollWidth;
    const text = document.createRange();
    text.selectNodeContents(terminal.querySelector('.xterm-rows > div') as HTMLElement);
    return text.getBoundingClientRect().right - scroller.getBoundingClientRect().right;
  });
  expect(pastEdge).toBeLessThan(0);
});
