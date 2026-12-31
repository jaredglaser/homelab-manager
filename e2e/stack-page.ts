import type { Locator, Page } from '@playwright/test';

export const barButtons = (page: Page) => page.getByRole('button', { name: /^(Deploy|Update images|Teardown|Delete Stack)$/ });

/** Deploy and Update images. The menu holds Teardown and Delete Stack on a phone. */
export const phoneBar = (page: Page) => page.getByRole('button', { name: /^(Deploy|Update images|More actions)$/ });

export async function openStackTab(page: Page, stack: string, tab: string): Promise<void> {
  await page.goto(`/stacks/${stack}`);
  await page.getByRole('tab', { name: tab }).click();
}

export const boxes = (locator: Locator) => locator.evaluateAll((all) => all.map((el) => {
  const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
  return { left: Math.round(left), right: Math.round(right), top: Math.round(top), bottom: Math.round(bottom), width: Math.round(width), height: Math.round(height) };
}));

export async function deployTimes(page: Page) {
  await openStackTab(page, 'plex', 'Deploys');
  await page.getByRole('button', { name: 'Approve' }).waitFor();
  return await boxes(page.getByText(/^\S+ \d+:\d\d:\d\d/));
}
