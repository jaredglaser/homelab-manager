import type { Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';
import { openStackTab } from './stack-page';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import { deployProgressTopic } from '@/lib/mux/protocol';

const DEPLOY_ID = 7;
const IMAGE = { name: 'lscr.io/linuxserver/plex:1.41.3', state: 'downloading', bytes: 214e6, totalBytes: 497e6, fraction: 0.43, stillMs: 0 } as const;
const PROGRESS: DeployProgress = { phase: 'pull', elapsedMs: 134_000, agentOutdated: false, images: [IMAGE], containers: [], lines: [] };
const MANY_SERVICES = Array.from({ length: 40 }, (_, i) => ({ name: `service-${i}`, state: 'not_started' as const, sinceMs: 0 }));

type MockWindow = Window & { __mockMux: { emit(topic: string, kind: 'data', payload: unknown): void } };

async function openRunningDeploy(page: Page): Promise<(progress: Partial<DeployProgress>) => Promise<void>> {
  await overrideServerFn(page, 'getDeployHistory', [{
    id: DEPLOY_ID, stack: 'plex', host: 'nas01', commitSha: 'a1b2c3d', envHash: '', status: 'in_progress', trigger: 'ui', action: 'deploy',
    forceRecreate: false, logs: null, createdAt: '2026-01-15T12:00:00.000Z',
  }]);
  await openStackTab(page, 'plex', 'Deploys');
  await expect(page.getByText('Deploy in progress').first()).toBeVisible();
  return async (progress) => await page.evaluate(([topic, payload]) => {
    (window as unknown as MockWindow).__mockMux.emit(topic, 'data', payload);
  }, [deployProgressTopic(DEPLOY_ID), { ...PROGRESS, ...progress }] as const);
}

test('a running deploy shows its downloads, then its containers', async ({ page }) => {
  const send = await openRunningDeploy(page);
  const bar = page.getByRole('status').filter({ hasText: /images|containers/ });

  await send({});
  await expect(page.getByText('Downloading images', { exact: true })).toBeVisible();
  await expect(page.getByText('214 MB of 497 MB')).toBeVisible();
  await expect(bar).toHaveText(/^Downloading images, 2m 1[4-9]s$/);

  await send({ images: [{ ...IMAGE, stillMs: 245_000 }] });
  await expect(page.getByText('No progress for 4 min')).toBeVisible();

  await send({ phase: 'up', containers: [{ name: 'plex', state: 'waiting_healthy', sinceMs: 80_000 }] });
  await expect(page.getByText('Starting containers', { exact: true })).toBeVisible();
  await expect(page.getByText(/^Waiting for its health check, 1m 2\ds$/)).toBeVisible();
  await expect(bar).toHaveText(/^Starting containers, 2m 1[4-9]s$/);

  await send({ agentOutdated: true, images: [], lines: ['Image plex Pulling'] });
  await expect(page.getByText('Update the agent on nas01 to see progress here.')).toBeVisible();
  await expect(page.getByText('Image plex Pulling')).toBeVisible();
});

for (const viewport of [{ width: 375, height: 812 }, { width: 1280, height: 720 }]) {
  test(`a running deploy with many services can be read to its end at ${viewport.width} px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const send = await openRunningDeploy(page);
    await send({ phase: 'up', containers: MANY_SERVICES });
    const last = page.getByText('service-39', { exact: true });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: 'Deploy', exact: true })).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.evaluate(() => scrollY)).toBe(0);
  });
}
