import type { CDPSession, Locator, Page } from '@playwright/test';

class Finger {
  constructor(private readonly cdp: CDPSession, private x = 0, private y = 0) {}

  async press(x: number, y: number): Promise<void> {
    [this.x, this.y] = [x, y];
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  }

  async moveBy(distance: number, sideways = 0): Promise<void> {
    const STEPS = 12;
    for (let step = 0; step < STEPS; step++) {
      this.y += distance / STEPS;
      this.x += sideways / STEPS;
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: this.x, y: this.y }] });
    }
  }

  async release(): Promise<void> {
    await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
}

export const newFinger = async (page: Page) => new Finger(await page.context().newCDPSession(page));

export async function center(target: Locator) {
  const box = await target.boundingBox();
  if (!box) throw new Error('the target is not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
