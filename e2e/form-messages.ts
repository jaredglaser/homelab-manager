import type { Locator, Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';

async function expectMessages(page: Page, messages: string[]): Promise<void> {
  for (const message of messages) await expect(page.getByRole('alert').filter({ hasText: message })).toHaveText(message);
}

// The demo banner hangs below the header and covers the top of the page, the New stack and Add Docker host buttons among it.
async function openPage(page: Page, path: string, demo: boolean): Promise<void> {
  await page.goto(path);
  if (demo) await page.getByRole('banner').getByRole('button', { name: 'Close' }).click();
}

export async function openAddDockerHost(page: Page, { demo = false }: { demo?: boolean } = {}): Promise<Locator> {
  await openPage(page, '/hosts', demo);
  await page.getByRole('button', { name: 'Add Docker host' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Docker host' });
  await expect(dialog.getByTestId('step-host-name')).toBeVisible();
  // A dialog scales in on open, so nothing in it holds still until that has finished.
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  return dialog;
}

export function alertPosition(body: Locator) {
  return body.evaluate((el) => {
    const shown = el.getBoundingClientRect();
    const alert = el.querySelector('[data-slot="alert"]')!.getBoundingClientRect();
    return {
      scrolled: el.scrollTop > 0,
      cutOff: Math.max(0, Math.ceil(shown.top - alert.top - 0.5), Math.ceil(alert.bottom - shown.bottom - 0.5)),
      sideways: el.scrollWidth - el.clientWidth,
    };
  });
}

export async function pressNextToVerify(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByTestId('step-verify')).toBeVisible();
  // The dialog takes the focus just after this step opens. Playwright clears a field by pressing Delete in it,
  // so without this wait the key can go to the dialog and the field keeps its value.
  await page.evaluate(() => new Promise(requestAnimationFrame));
}

export async function openVerifyStep(page: Page): Promise<Locator> {
  const devBox: AgentInventoryEntry = {
    id: 3,
    name: 'dev-box',
    agentUrl: '',
    capabilities: { docker: true },
    status: 'unknown',
    pending: true,
    version: null,
    agentImage: null,
    agentImageTag: null,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    update: null,
    enrollment: null,
    checkedAt: '2026-01-01T00:00:00.000Z',
  };
  await overrideServerFn(page, 'listAgentsInventory', [devBox]);
  await overrideServerFn(page, 'createPendingHost', {
    host: { id: devBox.id, name: devBox.name, status: 'pending' },
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'mock-public-key-x' },
  });
  await overrideServerFn(page, 'rotateHostTls', { hostId: devBox.id, at: '2020-01-01T00:00:00.000Z', started: true });
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Finish setup of dev-box' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Docker host' });
  await expect(dialog.getByText('docker-compose.yml').first()).toBeVisible();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await pressNextToVerify(page);
  await dialog.getByLabel('Agent host or IP').fill('192.168.1.50');
  return dialog;
}

/** The default mock session reads as auth turned off, which hides the git token section. */
export async function openSettingsAsAdmin(page: Page): Promise<void> {
  await overrideServerFn(page, 'getSession', { id: 7, email: 'admin@example.com', name: 'admin', role: 'admin' });
  await page.goto('/settings');
}

/** The messages the forms show from their buttons, registered by both the app and the demo spec so the two builds cannot drift. */
export function registerFormMessageTests({ demo }: { demo: boolean }): void {
  const openStacks = (page: Page) => openPage(page, '/stacks', demo);

  test('Add Docker host asks for a name from Next', async ({ page }) => {
    await openAddDockerHost(page, { demo });
    await page.getByRole('button', { name: 'Next' }).click();
    await expectMessages(page, ['Enter a name for this host.']);
    await expect(page.getByLabel('Host name')).toBeFocused();
  });

  test('Verify connection asks for the agent host and port', async ({ page }) => {
    await openAddDockerHost(page, { demo });
    await page.getByLabel('Host name').fill('dev-box');
    const next = page.getByRole('button', { name: 'Next' });
    await next.click();
    await expect(page.getByText('docker-compose.yml').first()).toBeVisible();
    await next.click();
    await pressNextToVerify(page);
    await page.getByLabel('Agent port').fill('');
    await page.getByRole('button', { name: 'Verify connection' }).click();
    await expectMessages(page, ['Enter the host name or IP address of the agent.', 'Enter a port from 1 to 65535.']);
  });

  test('Edit host asks for the full agent URL from Save', async ({ page }) => {
    await openPage(page, '/hosts', demo);
    await page.getByRole('button', { name: 'Edit homeserver', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Edit agent URL').fill('nas.local');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expectMessages(page, ['Enter the full agent URL, such as https://192.168.1.10:9090.']);
  });

  test('Create Stack asks for a name from Create Stack', async ({ page }) => {
    await openStacks(page);
    await page.getByRole('button', { name: 'New stack' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Create Stack' }).click();
    await expectMessages(page, ['Enter a name for this stack.']);
  });

  test('Create Stack with no managed hosts says where to add one, with Create Stack off', async ({ page }) => {
    await overrideServerFn(page, 'listManagedHostNames', []);
    await openStacks(page);
    await page.getByRole('button', { name: 'New stack' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('status')).toHaveText('Add a Docker host on the Hosts page.');
    await expect(dialog.getByRole('button', { name: 'Create Stack' })).toBeDisabled();
  });

  test('Generate Git Token asks for a label from Generate', async ({ page }) => {
    await openSettingsAsAdmin(page);
    await page.getByRole('button', { name: 'Generate Token' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
    await expectMessages(page, ['Enter a label for this token.']);
  });
}
