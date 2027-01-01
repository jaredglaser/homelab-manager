import type { CDPSession, Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { DOCKER_ENTITIES } from '@/lib/mock/entities';
import { logsTopic } from '@/lib/mux/protocol';

const container = DOCKER_ENTITIES.find((entity) => entity.containerName === 'nginx-proxy');
if (!container) throw new Error('nginx-proxy is not a mock container');
const TOPIC = logsTopic(container.host, container.containerId);

const IPHONE = { width: 402, height: 752 };
const KEYBOARD = 330;
/** Two paddings of 8 px and a part of a 14 px row. */
const LARGEST_GAP = 30;

/** Opens or closes a keyboard as on an iPhone, which lays it over the page and only makes `visualViewport` lower. */
async function setKeyboard(page: Page, open: boolean): Promise<void> {
  await page.evaluate((height) => {
    const viewport = window.visualViewport;
    if (!viewport) throw new Error('this browser has no visualViewport');
    Object.defineProperty(viewport, 'height', { configurable: true, get: () => window.innerHeight - height });
    viewport.dispatchEvent(new Event('resize'));
  }, open ? KEYBOARD : 0);
}

/** The number of lines after which each new line drops the oldest one. */
const FULL_LOG = 2300;

type MockWindow = Window & {
  __mockMuxTopicErrors?: string[];
  __mockMux: { emit(topic: string, kind: 'data', payload: unknown): void };
};

async function openTab(page: Page, name: 'Logs' | 'Terminal') {
  await page.goto('/docker');
  await page.getByText('nginx-proxy').first().tap();
  await page.getByRole('button', { name, exact: true }).first().tap();
  const dialog = page.getByRole('dialog');
  const rows = dialog.locator('.xterm-rows > div').filter({ visible: true });
  await expect(rows.first()).toBeVisible();
  return { dialog, rows };
}

async function openLogs(page: Page) {
  await page.addInitScript((topic) => {
    (window as unknown as MockWindow).__mockMuxTopicErrors = [topic];
  }, TOPIC);
  return await openTab(page, 'Logs');
}

async function sendLines(page: Page, from: number, to: number): Promise<void> {
  await page.evaluate(([topic, first, end]) => {
    for (let i = first; i < end; i++) (window as unknown as MockWindow).__mockMux.emit(topic, 'data', { text: `line ${i}`, stream: 'stdout' });
  }, [TOPIC, from, to] as const);
}

const lineNumber = async (row: Locator) => Number((await row.innerText()).replace(/\D/g, ''));

async function lineNumberAtRest(row: Locator): Promise<number> {
  let last = NaN;
  await expect.poll(async () => {
    const before = last;
    last = await lineNumber(row);
    return last === before;
  }, { intervals: [100] }).toBe(true);
  return last;
}

class Finger {
  constructor(private readonly cdp: CDPSession, private x = 0, private y = 0) {}

  async press(x: number, y: number): Promise<void> {
    [this.x, this.y] = [x, y];
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  }

  async moveBy(distance: number): Promise<void> {
    const STEPS = 12;
    for (let step = 0; step < STEPS; step++) {
      this.y += distance / STEPS;
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: this.x, y: this.y }] });
    }
  }

  async release(): Promise<void> {
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}

const newFinger = async (page: Page) => new Finger(await page.context().newCDPSession(page));

async function center(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('the target is not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('a swipe scrolls a log that keeps getting lines', async ({ page }) => {
  const { dialog, rows } = await openLogs(page);
  await sendLines(page, 0, FULL_LOG);
  await expect(rows.filter({ hasText: `line ${FULL_LOG - 1}` })).toBeVisible();
  const bottom = await lineNumber(rows.first());

  const finger = await newFinger(page);
  const { x, y } = await center(dialog);
  await finger.press(x, y);
  await finger.moveBy(200);
  await expect.poll(() => lineNumber(rows.first())).toBeLessThan(bottom - 10);
  const held = await lineNumberAtRest(rows.first());

  await sendLines(page, FULL_LOG, FULL_LOG + 50);
  await expect.poll(() => lineNumber(rows.first())).toBe(held);
  await finger.moveBy(100);
  await expect.poll(() => lineNumber(rows.first())).toBeLessThan(held - 4);
  await finger.release();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // A swipe can end a row above the bottom. The newest line is visible there too, but the log doesn't follow new ones.
  await expect(async () => {
    await finger.press(x, y);
    await finger.moveBy(-300);
    await finger.release();
    await expect.poll(() => lineNumber(rows.first()), { timeout: 200 }).toBe(bottom + 50);
  }).toPass();
  await sendLines(page, FULL_LOG + 50, FULL_LOG + 60);
  await expect(rows.filter({ hasText: `line ${FULL_LOG + 59}` })).toBeVisible();
});

test('a finger can drag the scrollbar of a log', async ({ page }) => {
  const { dialog, rows } = await openLogs(page);
  await sendLines(page, 0, 300);
  await expect(rows.filter({ hasText: 'line 299' })).toBeVisible();

  const finger = await newFinger(page);
  const { x, y } = await center(dialog.getByTestId('log-vertical-scrollbar').locator('> div'));
  await finger.press(x, y);
  await finger.moveBy(-y);
  await finger.release();
  await expect(rows.first()).toHaveText('line 0');
});

test('a swipe scrolls the terminal back, and typing returns to the prompt', async ({ page }) => {
  await page.routeWebSocket(/\/api\/docker-exec\//, (socket) => {
    socket.send(Buffer.from(Array.from({ length: 300 }, (_, i) => `row ${i}\r\n`).join('') + '$ '));
    socket.onMessage((text) => {
      if (!String(text).startsWith('{')) socket.send(Buffer.from(String(text)));
    });
  });
  const { dialog, rows } = await openTab(page, 'Terminal');
  const lastRow = rows.filter({ hasText: 'row 299' });
  await expect(lastRow).toBeVisible();

  const finger = await newFinger(page);
  const { x, y } = await center(dialog);
  await finger.press(x, y);
  await finger.moveBy(250);
  await finger.release();
  await expect(lastRow).toHaveCount(0);

  // A tap while the swipe still rolls only stops it.
  await lineNumberAtRest(rows.first());
  await page.touchscreen.tap(x, y);
  await page.keyboard.type('ls');
  await expect(rows.filter({ hasText: '$ ls' })).toBeVisible();
});

async function openStackTerminal(page: Page) {
  await page.goto('/stacks/plex');
  await page.getByRole('tab', { name: 'Containers' }).tap();
  await page.getByRole('button', { name: 'Terminal', exact: true }).first().tap();
  const dialog = page.getByRole('dialog');
  return { dialog, rows: dialog.locator('.xterm-rows > div') };
}

const TERMINAL_WINDOWS = [
  { where: 'the Docker page', open: (page: Page) => openTab(page, 'Terminal') },
  { where: 'the stack page', open: openStackTerminal },
];

for (const { where, open } of TERMINAL_WINDOWS) test(`the prompt stays right above an iPhone keyboard on ${where}`, async ({ page }) => {
  await page.setViewportSize(IPHONE);
  const send: ((text: string) => void)[] = [];
  const output = (name: string) => Array.from({ length: 100 }, (_, i) => `${name} ${i}\r\n`).join('') + '$ ';
  await page.routeWebSocket(/\/api\/docker-exec\//, (socket) => {
    send.push((text) => { socket.send(Buffer.from(text)); });
    socket.send(Buffer.from(output('row')));
    socket.onMessage((text) => {
      if (!String(text).startsWith('{')) socket.send(Buffer.from(String(text)));
    });
  });
  const { dialog, rows } = await open(page);
  const prompt = rows.filter({ hasText: '$' });
  const expectPromptAbove = (bottom: number) => expect(async () => {
    const box = await prompt.boundingBox();
    const gap = box ? bottom - box.y - box.height : NaN;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(LARGEST_GAP);
  }).toPass({ timeout: 5000 });
  const aboveKeyboard = IPHONE.height - KEYBOARD;
  const windowBottom = async () => {
    const box = await dialog.boundingBox();
    return box ? box.y + box.height : NaN;
  };
  await expect(prompt).toBeVisible();
  const bottomWithoutKeyboard = await windowBottom();
  await expectPromptAbove(bottomWithoutKeyboard);

  await dialog.locator('.xterm-screen').filter({ visible: true }).tap();
  await setKeyboard(page, true);
  await expectPromptAbove(aboveKeyboard);
  await expect(dialog.getByRole('button', { name: /^Close/ })).toBeInViewport({ ratio: 1 });
  await page.keyboard.type('ls');
  await expect(prompt).toHaveText('$ ls');
  await expectPromptAbove(aboveKeyboard);
  send.at(-1)?.('\r\n' + output('file'));
  await expect(rows.filter({ hasText: 'file 99' })).toBeVisible();
  await expectPromptAbove(aboveKeyboard);

  const finger = await newFinger(page);
  await finger.press(200, 150);
  await finger.moveBy(200);
  await finger.release();
  await expect(prompt).toHaveCount(0);
  await expect(async () => {
    await finger.press(200, 400);
    await finger.moveBy(-300);
    await finger.release();
    await expect(prompt).toBeVisible({ timeout: 200 });
  }).toPass();
  await expectPromptAbove(aboveKeyboard);

  await setKeyboard(page, false);
  await expectPromptAbove(bottomWithoutKeyboard);
});

test('the newest line of a log is on the screen with the phone held sideways', async ({ page }) => {
  await page.setViewportSize({ width: 863, height: 360 });
  const { rows } = await openLogs(page);
  await sendLines(page, 0, 300);
  await expect(rows.filter({ hasText: 'line 299' })).toBeInViewport({ ratio: 1 });
});
