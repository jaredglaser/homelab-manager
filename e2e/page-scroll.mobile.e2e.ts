import type { Locator, Page, Request } from '@playwright/test';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';
import { functionIdFromUrl, resolveFunctionName } from '@/lib/mock/handlers/function-id';
import { test, expect, overrideServerFn } from './fixtures';
import { center, newFinger } from './finger';

const PORTRAIT = { width: 402, height: 752 };
const LANDSCAPE = { width: 752, height: 402 };
const COMPUTER = { width: 1440, height: 900 };

const numbered = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i + 1));

const HOSTS = numbered(20, (id): AgentInventoryEntry => ({
  id, name: `host-${id}`, agentUrl: `https://10.0.0.${id}:9090`, capabilities: { docker: true }, status: 'online', pending: false,
  version: '0.4.1', agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest', agentImageTag: 'latest', agentImageDigest: null,
  agentOutOfDate: false, failure: null, update: null, enrollment: null, checkedAt: '2026-01-15T12:00:00.000Z',
}));

const DEPLOYS = numbered(100, (id) => ({
  id, stack: 'plex', host: 'nas01', commitSha: `c${String(id).padStart(6, '0')}`, envHash: 'abc123', status: 'succeeded', trigger: 'ui', action: 'deploy',
  forceRecreate: false, logs: '', createdAt: '2026-01-15T12:00:00.000Z',
}));

const drift = (count: number) => ({
  items: numbered(count, (i) => ({ kind: 'content', host: 'nas01', stack: `drifted-${i}`, repoComposeHash: 'a', agentComposeHash: 'b', latestDeployStatus: 'succeeded' })),
  summary: { total: count, ghost: 0, untracked: 0, content: count },
  scanErrors: [],
  hostAnomalies: [],
});

const ROLES = ['admin', 'operator', 'viewer'] as const;
type Role = typeof ROLES[number];

async function signInAs(page: Page, role: Role) {
  await overrideServerFn(page, 'getSession', { id: 7, email: `${role}@example.com`, name: role, role });
}

async function fillLists(page: Page) {
  await overrideServerFn(page, 'listAgentsInventory', HOSTS);
  await overrideServerFn(page, 'getDeployHistory', DEPLOYS);
  await overrideServerFn(page, 'scanDrift', drift(6));
}

const pageOverflow = (page: Page) => page.evaluate(() => {
  const { scrollHeight, scrollWidth } = document.documentElement;
  return { below: scrollHeight - innerHeight, beside: scrollWidth - innerWidth };
});

const header = (page: Page) => page.getByRole('navigation', { name: 'Main navigation' });

async function swipe(page: Page, { x, y }: { x: number; y: number }, distance: number, sideways = 0) {
  const finger = await newFinger(page);
  await finger.press(x, y);
  await finger.moveBy(distance, sideways);
  await finger.release();
}

/** Swipes until `target` is completely on the screen. */
async function swipeTo(page: Page, target: Locator) {
  const { width, height } = page.viewportSize() ?? PORTRAIT;
  await expect(async () => {
    const towards = (await center(target)).y > height / 2 ? -1 : 1;
    await swipe(page, { x: width / 2, y: height * (towards < 0 ? 0.8 : 0.4) }, towards * height * 0.3);
    await expect(target).toBeInViewport({ ratio: 1, timeout: 200 });
  }).toPass({ timeout: 10_000 });
}

async function openTab(page: Page, tab: string) {
  await page.getByRole('tab', { name: tab }).click();
  await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
}

async function expectNoOverflow(page: Page, where: string) {
  for (const size of [PORTRAIT, LANDSCAPE, COMPUTER]) {
    await page.setViewportSize(size);
    expect(await pageOverflow(page), `${where} at ${size.width} x ${size.height}`).toEqual({ below: 0, beside: 0 });
  }
}

const PAGES = [
  ['/hosts', (page: Page) => page.getByText('host-20', { exact: true })],
  ['/settings', (page: Page) => page.getByText('Database Flush Logging')],
  ['/stacks', (page: Page) => page.getByRole('heading', { name: 'Stacks Overview' })],
  ['/docker', (page: Page) => page.getByText('nginx-proxy')],
  ['/zfs', (page: Page) => page.getByTestId('zfs-state-chip')],
  ['/proxmox', (page: Page) => page.getByText(/VMs/)],
] as const;

for (const role of ROLES) {
  for (const [path, shown] of PAGES) {
    test(`${path} is not larger than the screen for the role ${role}`, async ({ page }) => {
      await signInAs(page, role);
      await fillLists(page);
      await page.goto(path);
      await expect(shown(page).first()).toBeAttached();
      await expectNoOverflow(page, path);
    });
  }

  test(`no tab of a stack is larger than the screen for the role ${role}`, async ({ page }) => {
    await signInAs(page, role);
    await fillLists(page);
    await page.goto('/stacks/plex');
    const tabs = ['Compose', ...(role === 'viewer' ? [] : ['Secrets']), 'Containers', 'Deploys'];
    for (const tab of tabs) {
      await openTab(page, tab);
      if (tab === 'Deploys') await expect(page.getByText('c000100')).toBeAttached();
      await expectNoOverflow(page, tab);
    }
  });
}

for (const { name, open, last } of [
  { name: 'Hosts', open: (page: Page) => page.goto('/hosts'), last: (page: Page) => page.getByText('Proxmox clusters').last() },
  { name: 'Settings', open: (page: Page) => page.goto('/settings'), last: (page: Page) => page.getByText('Database Flush Logging') },
  { name: 'Deploys', open: async (page: Page) => { await page.goto('/stacks/plex'); await openTab(page, 'Deploys'); }, last: (page: Page) => page.getByText('c000100') },
]) {
  test(`a viewer cannot scroll past the end of ${name}`, async ({ page }) => {
    await page.setViewportSize(PORTRAIT);
    await signInAs(page, 'viewer');
    await fillLists(page);
    await open(page);
    await last(page).scrollIntoViewIfNeeded();
    for (let i = 0; i < 5; i++) await swipe(page, { x: 200, y: 600 }, -400);
    await expect(last(page)).toBeInViewport();
    await expect(header(page)).toBeInViewport({ ratio: 1 });
    await page.mouse.move(200, 500);
    for (let i = 0; i < 5; i++) await page.mouse.wheel(0, 2000);
    await expect(header(page)).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => scrollY)).toBe(0);
  });
}

for (const size of [PORTRAIT, { width: 360, height: 640 }, LANDSCAPE]) {
  test(`everything on Stacks can be reached with six drifted stacks at ${size.width} x ${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await overrideServerFn(page, 'scanDrift', drift(6));
    await page.goto('/stacks');
    for (const target of [
      ...numbered(6, (i) => page.getByText(`drifted-${i}`)),
      page.getByRole('button', { name: 'New stack' }),
      page.getByText(/\d+ running/).last(),
    ]) await swipeTo(page, target);
    await expect(header(page)).toBeInViewport({ ratio: 1 });
  });
}

test('everything on Stacks can be reached with the mouse wheel in a low window on a computer', async ({ page }) => {
  await page.setViewportSize(COMPUTER);
  await overrideServerFn(page, 'scanDrift', drift(12));
  await page.goto('/stacks');
  await expect(page.getByText('drifted-12')).toBeAttached();
  const lastHost = page.getByText(/\d+ running/).last();
  await expect(lastHost).not.toBeInViewport();
  await page.mouse.move(700, 600);
  await expect(async () => {
    await page.mouse.wheel(0, 2000);
    await expect(lastHost).toBeInViewport({ ratio: 1, timeout: 200 });
  }).toPass();
  await expect(page.getByRole('button', { name: 'New stack' })).toBeInViewport({ ratio: 1 });
  await expect(header(page)).toBeInViewport({ ratio: 1 });
});

test('New stack can be reached with no stack on a phone in landscape', async ({ page }) => {
  await page.setViewportSize(LANDSCAPE);
  await overrideServerFn(page, 'listStacks', []);
  await overrideServerFn(page, 'scanDrift', drift(6));
  await page.goto('/stacks');
  await expect(page.getByText('No stacks yet.')).toBeAttached();
  await swipeTo(page, page.getByRole('button', { name: 'New stack' }));
});

/** The bodies of the requests that change a setting: every one sent, and those already answered. */
function watchSaves(page: Page) {
  const saves = { sent: [] as string[], answered: [] as string[] };
  const collect = (bodies: string[]) => (request: Request) => {
    const id = functionIdFromUrl(request.url());
    if (id && resolveFunctionName(id)?.startsWith('update')) bodies.push(request.postData() ?? '');
  };
  page.on('request', collect(saves.sent));
  page.on('requestfinished', collect(saves.answered));
  return saves;
}

const thumb = (slider: Locator) => slider.locator('[data-slot="slider-thumb"]');
const valueOf = async (slider: Locator) => Number(await slider.getByRole('slider').getAttribute('aria-valuenow'));
const toMiddle = (slider: Locator) => slider.evaluate((el) => { el.scrollIntoView({ block: 'center' }); });

const settingsScroll = (page: Page) => page.getByRole('heading', { name: 'Settings', exact: true }).evaluate((title) => {
  const area = title.closest('.overflow-y-auto');
  if (!area) throw new Error('Settings has no scrolling area');
  return area.scrollTop;
});

async function openSlider(page: Page, name: string) {
  await page.setViewportSize(PORTRAIT);
  await page.goto('/settings');
  const slider = page.locator(`[data-slot="slider"][aria-label="${name}"]`);
  await toMiddle(slider);
  return slider;
}

for (const name of ['Chart Window', 'Update Interval']) {
  test(`a swipe over the ${name} slider scrolls the page and keeps the value`, async ({ page }) => {
    const saves = watchSaves(page);
    const slider = await openSlider(page, name);
    const value = await valueOf(slider);
    for (let i = 0; i < 10; i++) {
      const before = await settingsScroll(page);
      const distance = i % 2 === 0 ? -150 : 150;
      await swipe(page, await center(i < 6 ? slider : thumb(slider)), distance, i % 3 === 0 ? 0 : 50);
      await expect.poll(async () => Math.sign(await settingsScroll(page) - before)).toBe(-Math.sign(distance));
      await toMiddle(slider);
    }
    expect(await valueOf(slider)).toBe(value);
    expect(saves.sent).toEqual([]);
  });

  test(`a swipe in an arc over the ${name} slider scrolls the page and keeps the value`, async ({ page }) => {
    const slider = await openSlider(page, name);
    const value = await valueOf(slider);
    for (const from of [slider, thumb(slider)]) {
      await toMiddle(slider);
      const before = await settingsScroll(page);
      const { x, y } = await center(from);
      const finger = await newFinger(page);
      await finger.press(x, y);
      await finger.moveBy(-4, 10);
      await finger.moveBy(-200);
      await finger.release();
      await expect.poll(() => settingsScroll(page)).toBeGreaterThan(before);
      expect(await valueOf(slider)).toBe(value);
    }
  });

  test(`a finger sets the ${name} slider by dragging sideways and by a tap`, async ({ page }) => {
    const saves = watchSaves(page);
    const slider = await openSlider(page, name);
    const before = await valueOf(slider);
    await swipe(page, await center(thumb(slider)), 10, 200);
    await expect.poll(() => valueOf(slider)).toBeGreaterThan(before);
    const dragged = await valueOf(slider);

    const { x, y } = await center(slider);
    await page.touchscreen.tap(x + 160, y);
    await expect.poll(() => valueOf(slider)).toBeGreaterThan(dragged);
    const tapped = await valueOf(slider);
    await expect.poll(() => saves.answered.some((body) => body.includes(`"${tapped}"`))).toBe(true);
    await page.reload();
    await expect.poll(() => valueOf(slider)).toBe(tapped);
  });
}

test('a swipe over a switched-off slider scrolls the page', async ({ page }) => {
  const slider = await openSlider(page, 'Raw Data retention');
  const before = await settingsScroll(page);
  await swipe(page, await center(slider), 150);
  await expect.poll(() => settingsScroll(page)).toBeLessThan(before);
});

test('a mouse, Home and End set a slider', async ({ page }) => {
  const slider = await openSlider(page, 'Chart Window');
  const { x, y } = await center(slider);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await expect.poll(() => valueOf(slider)).toBeGreaterThan(60);
  const clicked = await valueOf(slider);
  await page.mouse.move(x + 100, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => valueOf(slider)).toBeGreaterThan(clicked);
  await page.keyboard.press('Home');
  await expect.poll(() => valueOf(slider)).toBe(60);
  await page.keyboard.press('End');
  await expect.poll(() => valueOf(slider)).toBe(1800);
});
