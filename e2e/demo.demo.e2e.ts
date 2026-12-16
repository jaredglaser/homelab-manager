import { test, expect } from './fixtures';
import { registerFormMessageTests } from './form-messages';

test('public demo boots with banner and mocked data', async ({ page }) => {
  await page.goto('/');

  await expect(page).toHaveURL(/\/docker$/);
  await expect(page.getByText('Demo mode')).toBeVisible();
  await expect(page.getByText('plex', { exact: false }).first()).toBeVisible();
});

test('the Hosts page holds all three kinds of host, and Settings holds none of them', async ({ page }) => {
  await page.goto('/hosts');
  await expect(page.locator('section h2')).toHaveText(['Docker hosts', 'ZFS nodes', 'Proxmox clusters']);
  await expect(page.getByTestId('agent-row-homeserver')).toBeVisible();
  await expect(page.locator('#proxmox').getByText('homelab', { exact: true })).toBeVisible();

  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Your preferences' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Managed Hosts' })).toHaveCount(0);
  await expect(page.locator('#proxmox, #managed-hosts')).toHaveCount(0);
});

test.describe('the form messages from each button', () => {
  registerFormMessageTests({ demo: true });
});
