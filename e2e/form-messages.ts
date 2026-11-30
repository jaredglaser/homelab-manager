import type { Page } from '@playwright/test';
import { test, expect, overrideServerFn } from './fixtures';

async function expectMessages(page: Page, messages: string[]): Promise<void> {
  for (const message of messages) await expect(page.getByRole('alert').filter({ hasText: message })).toHaveText(message);
}

async function openAddHostWizard(page: Page): Promise<void> {
  await page.goto('/settings');
  await expect(page.getByTestId('step-capabilities')).toBeVisible();
}

/** The default mock session reads as auth turned off, which hides the git token section. */
export async function openSettingsAsAdmin(page: Page): Promise<void> {
  await overrideServerFn(page, 'getSession', { id: 7, email: 'admin@example.com', name: 'admin', role: 'admin' });
  await page.goto('/settings');
}

/** The messages the forms show from their buttons, registered by both the app and the demo spec so the two builds cannot drift. */
export function registerFormMessageTests({ demo }: { demo: boolean }): void {
  // The demo banner hangs below the header and covers the top of the page, the New stack button among it.
  async function openStacks(page: Page) {
    await page.goto('/stacks');
    if (demo) await page.getByRole('banner').getByRole('button', { name: 'Close' }).click();
  }

  test('Add Host asks for a name from Next', async ({ page }) => {
    await openAddHostWizard(page);
    await page.getByRole('button', { name: 'Next' }).click();
    await expectMessages(page, ['Enter a name for this host.']);
    await expect(page.getByLabel('Host Name')).toBeFocused();
  });

  test('Add Host asks for a capability from Next', async ({ page }) => {
    await openAddHostWizard(page);
    await page.getByLabel('Host Name').fill('dev-box');
    await page.getByLabel('Docker capability').click();
    await page.getByRole('button', { name: 'Next' }).click();
    await expectMessages(page, ['Select at least one capability.']);
  });

  test('ZFS Setup asks for each id from Next', async ({ page }) => {
    await openAddHostWizard(page);
    await page.getByLabel('Host Name').fill('dev-box');
    await page.getByLabel('ZFS capability').click();
    await page.getByRole('button', { name: 'Next' }).click();
    await expect(page.getByTestId('step-zfs-setup')).toBeVisible();
    await page.getByRole('button', { name: 'Next' }).click();
    await expectMessages(page, [
      'Enter the number after uid= in the command output.',
      'Enter the number before (zfs) in the command output.',
      'Enter the number after docker:x: in the output of getent group docker.',
    ]);
  });

  test('Verify Connection asks for the agent host and port', async ({ page }) => {
    await openAddHostWizard(page);
    await page.getByLabel('Host Name').fill('dev-box');
    const next = page.getByRole('button', { name: 'Next' });
    await next.click();
    await expect(page.getByText('docker-compose.yml').first()).toBeVisible();
    await next.click();
    await next.click();
    await page.getByLabel('Agent port').fill('');
    await page.getByRole('button', { name: 'Verify Connection' }).click();
    await expectMessages(page, ['Enter the host name or IP address of the agent.', 'Enter a port from 1 to 65535.']);
  });

  test('Edit Host asks for the full agent URL from Save', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'edit host' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Edit Agent URL').fill('nas.local');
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
    await expect(dialog.getByRole('status')).toHaveText('Add a host under Settings, then Managed Hosts.');
    await expect(dialog.getByRole('button', { name: 'Create Stack' })).toBeDisabled();
  });

  test('Generate Git Token asks for a label from Generate', async ({ page }) => {
    await openSettingsAsAdmin(page);
    await page.getByRole('button', { name: 'Generate Token' }).first().click();
    await page.getByRole('dialog').getByRole('button', { name: 'Generate' }).click();
    await expectMessages(page, ['Enter a label for this token.']);
  });
}
