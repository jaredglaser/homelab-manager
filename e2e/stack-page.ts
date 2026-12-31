import type { Locator, Page } from '@playwright/test';
import { expect, overrideServerFn } from './fixtures';

export const barButtons = (page: Page) => page.getByRole('button', { name: /^(Deploy|Update images|Teardown|Delete Stack)$/ });

export async function openStackTab(page: Page, stack: string, tab: string): Promise<void> {
  await page.goto(`/stacks/${stack}`);
  await page.getByRole('tab', { name: tab }).click();
}

export const boxes = (locator: Locator) => locator.evaluateAll((all) => all.map((el) => {
  const { left, right, top, bottom, width } = el.getBoundingClientRect();
  return { left: Math.round(left), right: Math.round(right), top: Math.round(top), bottom: Math.round(bottom), width: Math.round(width) };
}));

export async function deployTimes(page: Page) {
  await openStackTab(page, 'plex', 'Deploys');
  await page.getByRole('button', { name: 'Approve' }).waitFor();
  return await boxes(page.getByText(/^\S+ \d+:\d\d:\d\d/));
}

const stackWithLongFile = (services: number) => ({
  name: 'plex', host: 'nas01', syncStatus: 'synced', deployMode: 'manual', lastDeployCommitSha: 'a1b2c3d', currentCommitSha: 'a1b2c3d', variableNames: [], envNames: [], icon: null,
  composeContent: ['services:', ...Array.from({ length: services }, (_, i) => `  service${i}: { image: "nginx" }`)].join('\n'),
});
const DRIFT = {
  items: [{ kind: 'content', host: 'nas01', stack: 'plex', repoComposeHash: 'a', agentComposeHash: 'b', latestDeployStatus: 'succeeded' }],
  summary: { ghost: 0, untracked: 0, content: 1 }, scanErrors: [], hostAnomalies: [],
};

export async function openLongFileWithWarning(page: Page, services = 100) {
  await overrideServerFn(page, 'getStackDetail', stackWithLongFile(services));
  await overrideServerFn(page, 'scanDrift', DRIFT);
  await page.goto('/stacks/plex');
  await expect(page.getByText('service1:')).toBeAttached();
  await expect(page.getByRole('button', { name: 'Adopt host version' })).toBeVisible();
}

/** The name of the service whose line is in the middle of the visible text, once the page has stopped moving after a swipe. */
export const lineInTheMiddle = (page: Page) => page.locator('.monaco-editor').first().evaluate(async (editor) => {
  const nextFrame = () => new Promise((resolve) => { requestAnimationFrame(resolve); });
  const firstLine = () => editor.querySelector('.view-line')?.textContent;
  for (let still = 0, before = firstLine(); still < 15; before = firstLine()) {
    await nextFrame();
    still = firstLine() === before ? still + 1 : 0;
  }
  const visible = [...editor.querySelectorAll('.view-line')].filter((line) => {
    if (!line.textContent.includes('service')) return false;
    const { left, top, height } = line.getBoundingClientRect();
    return line.contains(document.elementFromPoint(left + 30, top + height / 2));
  }).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
  return `${visible[Math.floor(visible.length / 2)].textContent.trim().split(':')[0]}:`;
});

/** False for a line off the screen or behind the toolbar or the buttons. */
export const isUncovered = (line: Locator) => line.evaluate((el) => {
  const { left, top, height } = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(left + 2, top + height / 2));
});

/** The first line of the long file is "services:", so service0 is on line 2. */
export const lineNumberOf = (service: string) => Number(service.replace(/\D/g, '')) + 2;
