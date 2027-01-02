import type { Locator, Page } from '@playwright/test';
import { generateProxmoxSnapshot } from '@/lib/mock/generators/proxmox';
import { test, expect } from './fixtures';

const UPRIGHT = [[402, 752], [360, 640]] as const;
const TURNED = [[752, 402], [844, 390], [640, 360]] as const;
const LAST_GUEST = 'guest-38';

async function openWithManyGuests(page: Page, width: number, height: number, unreachable = false) {
  await page.setViewportSize({ width, height });
  if (unreachable) await page.addInitScript(() => {
    (window as unknown as { __mockProxmoxState: unknown }).__mockProxmoxState = [
      { connectionId: '1', host: 'pve.lan', port: 8006, state: 'unreachable', lastSuccessAt: null, updatedAt: 0 },
    ];
  });
  await page.goto('/proxmox');
  await expect(page.getByText('ubuntu-server')).toBeAttached();

  const rows = generateProxmoxSnapshot(new Date());
  const guest = rows.find((row) => row.entity_type === 'lxc')!;
  const guests = Array.from({ length: 38 }, (_, i) => ({ ...guest, vmid: 901 + i, entity_id: `lxc/${901 + i}`, entity_name: `guest-${i + 1}` }));
  await page.evaluate((payload) => {
    const { __mockMux } = window as unknown as { __mockMux: { emit: (topic: string, kind: string, payload: unknown) => void } };
    __mockMux.emit('stats:proxmox', 'data', payload);
  }, guests);
  await expect(page.getByText(LAST_GUEST, { exact: true })).toBeAttached();
  if (unreachable) await expect(page.getByRole('alert').filter({ hasText: "Can't reach" })).toBeAttached();
}

/** Moves a finger up by `distance` px. */
async function swipeUp(page: Page, x: number, from: number, distance: number) {
  const client = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: { x: number; y: number }[]) =>
    client.send('Input.dispatchTouchEvent', { type, touchPoints });
  await touch('touchStart', [{ x, y: from }]);
  for (let by = 20; by <= distance; by += 20) await touch('touchMove', [{ x, y: from - by }]);
  await touch('touchEnd', []);
  await client.detach();
}

const topOf = (page: Page, text: string) => page.getByText(text, { exact: true }).first().evaluate((el) => el.getBoundingClientRect().top);

for (const [width, height] of [...UPRIGHT, ...TURNED]) {
  for (const unreachable of [false, true]) {
    test(`the whole Proxmox page scrolls at ${width} x ${height}${unreachable ? ' with a notice' : ''}`, async ({ page }) => {
      await openWithManyGuests(page, width, height, unreachable);
      const header = page.locator('header').first();
      const headerBox = await header.boundingBox();

      const card = (await page.getByText('Cluster', { exact: true }).boundingBox())!;
      const cardsTop = await topOf(page, 'Cluster');
      await swipeUp(page, card.x + 10, card.y + 10, 100);
      await expect.poll(() => topOf(page, 'Cluster')).toBeLessThan(cardsTop - 50);

      const lastGuest = page.getByText(LAST_GUEST, { exact: true });
      await expect(async () => {
        await swipeUp(page, width / 2, height - 40, height / 2);
        await expect(lastGuest).toBeInViewport({ ratio: 1, timeout: 100 });
      }).toPass({ timeout: 20_000 });
      await expect(page.getByText('Cluster', { exact: true })).not.toBeInViewport();

      await expect(async () => {
        await swipeUp(page, width / 2, height - 40, height / 2);
        await expect(page.getByText('local', { exact: true }).last()).toBeInViewport({ ratio: 1, timeout: 100 });
      }).toPass();

      expect(await header.boundingBox()).toEqual(headerBox);
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    });
  }
}

/** The top of a control once nothing unfolds any more and the rows around it are drawn, which gives them their real height. */
async function restingTop(control: Locator) {
  let previous = Number.NaN;
  await expect.poll(async () => {
    const last = previous;
    previous = (await control.boundingBox())!.y;
    return previous === last;
  }, { intervals: [300] }).toBe(true);
  return previous;
}

test('the page keeps its place while numbers change and while guests, storage and a node close and open', async ({ page }) => {
  await openWithManyGuests(page, 752, 402);
  const numbers = page.locator('.group.grid').filter({ hasText: 'ubuntu-server' });

  for (const name of [/^LXC Containers/, /^Storage/, /^pve2/]) {
    const control = page.getByRole('button', { name }).last();
    await control.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const top = await restingTop(control);
    const before = await numbers.textContent();
    await expect(numbers).not.toHaveText(before!);
    expect((await control.boundingBox())!.y, `${name} while numbers change`).toBe(top);

    for (const expanded of ['false', 'true']) {
      await control.click();
      await expect(control).toHaveAttribute('aria-expanded', expanded);
      await restingTop(control);
      await expect(control, `${name} after expanded=${expanded}`).toBeInViewport({ ratio: 1 });
    }
  }
});
