import { test, expect } from './fixtures';
import { registerFormMessageTests } from './form-messages';
import { hostKeyConfirmPrompt, hostKeyWhereToFind, setupScriptIntro } from '@/lib/zfs/node-state';
import { MOCK_HOST_KEY_FINGERPRINT } from '@/lib/mock/functions/zfs.functions';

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

test('demo shows the pasteable setup script and the host key on its own line', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill('demo-node');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByTestId('zfs-setup-intro')).toHaveText(setupScriptIntro('demo-node'));
  const script = await page.getByTestId('zfs-setup-script').evaluate((el) => el.textContent);
  expect(script.startsWith("sh <<'HLM_SETUP'\n{\n")).toBe(true);
  expect(script.endsWith('} </dev/null\nHLM_SETUP\n')).toBe(true);
  await page.getByRole('button', { name: 'I ran it, connect' }).click();
  const confirm = page.getByTestId('zfs-host-key-confirm');
  await expect(confirm.locator(':scope > *')).toHaveText([hostKeyConfirmPrompt('demo-node'), MOCK_HOST_KEY_FINGERPRINT, hostKeyWhereToFind('demo-node').replaceAll('`', '')]);
});
