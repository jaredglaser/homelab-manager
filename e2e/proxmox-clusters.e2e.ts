import type { Locator, Page } from '@playwright/test';
import { test, expect, acceptServerFns, overrideServerFn, rejectServerFn } from './fixtures';

async function openProxmoxClusters(
  page: Page,
  role: 'viewer' | 'operator' | 'admin' = 'admin',
  saved: 'one' | 'none' = 'one',
): Promise<Locator> {
  await overrideServerFn(page, 'getSession', { id: 7, email: `${role}@example.com`, name: role, role });
  if (saved === 'none') await overrideServerFn(page, 'listProxmoxConnections', []);
  await page.goto('/hosts#proxmox');
  const section = page.locator('#proxmox');
  await expect(section.getByText(saved === 'one' ? 'homelab' : 'No Proxmox cluster added yet.', { exact: true })).toBeVisible();
  return section;
}

async function fillNewCluster(page: Page, section: Locator): Promise<Locator> {
  await section.getByRole('button', { name: 'Add cluster' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Address').fill('pve.lan');
  await dialog.getByLabel('Token ID (user@realm!token)').fill('root@pam!homelab-manager');
  await dialog.getByLabel('Token secret').fill('12345678-1234-1234-1234-123456789012');
  return dialog;
}

test('labels the Proxmox form fields', async ({ page }) => {
  const section = await openProxmoxClusters(page, 'admin', 'none');

  await section.getByRole('button', { name: 'Add cluster' }).click();
  const add = page.getByRole('dialog');
  for (const label of ['Address', 'Port', 'Token ID (user@realm!token)', 'Token secret', 'Allow self-signed certificate']) {
    await expect(add.getByText(label, { exact: true })).toBeVisible();
  }
});

test('offers no second cluster, keeps the stored secret on an edit, and asks for it again once the port changes', async ({ page }) => {
  const section = await openProxmoxClusters(page);
  await expect(section.getByRole('button', { name: 'Add cluster' })).toHaveCount(0);

  await section.getByRole('button', { name: 'Edit homelab' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Stored encrypted. Leave blank to keep the current secret.', { exact: true })).toBeVisible();
  await dialog.getByLabel('Port').fill('8007');
  await expect(dialog.getByText('Enter the token secret again, because the address, port or token ID changed.', { exact: true })).toBeVisible();
  await dialog.getByLabel('Port').fill('8006');
  await expect(dialog.getByText('Stored encrypted. Leave blank to keep the current secret.', { exact: true })).toBeVisible();
});

const EMPTY_FORM_MESSAGES = [
  'Enter the host name or IP address of your Proxmox server.',
  'Enter a port from 1 to 65535.',
  'Enter the token ID as user@realm!token, for example root@pam!homelab-manager.',
  'Enter the token secret. Proxmox shows it only once, when you create the token.',
];

for (const press of ['Save', 'Test connection']) {
  test(`${press} on an empty form names every missing field and puts the cursor in Address`, async ({ page }) => {
    const section = await openProxmoxClusters(page, 'admin', 'none');
    await section.getByRole('button', { name: 'Add cluster' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Port').fill('');
    await dialog.getByRole('button', { name: press }).click();

    await expect(dialog.getByRole('alert')).toHaveText(EMPTY_FORM_MESSAGES);
    await expect(dialog.getByLabel('Address')).toBeFocused();
  });
}

for (const [code, label, message] of [
  ['address_taken', 'Address', 'A Proxmox connection to pve.lan already exists.'],
  ['secret_required', 'Token secret', 'Enter the token secret again, because the address, port or token ID changed.'],
] as const) {
  test(`puts a save refused with ${code} under ${label}, with the cursor there`, async ({ page }) => {
    await overrideServerFn(page, 'saveProxmoxConnection', { ok: false, code });
    const section = await openProxmoxClusters(page, 'admin', 'none');
    const dialog = await fillNewCluster(page, section);
    await dialog.getByRole('button', { name: 'Save' }).click();

    await expect(dialog.getByRole('alert')).toHaveText([message]);
    await expect(dialog.getByLabel(label, { exact: true })).toHaveAccessibleDescription(message);
    await expect(dialog.getByLabel(label, { exact: true })).toBeFocused();
  });
}

for (const [width, height] of [[375, 812], [360, 640], [320, 640]] as const) {
  test.describe(`at ${width}x${height}`, () => {
    test.use({ viewport: { width, height } });

    test('scrolls the fields and keeps the buttons in view with every error showing', async ({ page }) => {
      const section = await openProxmoxClusters(page, 'admin', 'none');
      await section.getByRole('button', { name: 'Add cluster' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByLabel('Port').fill('');
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog.getByRole('alert')).toHaveText(EMPTY_FORM_MESSAGES);

      const body = dialog.locator('[data-slot="dialog-body"]');
      expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      const expectButtonsInView = async () => {
        for (const name of ['Cancel', 'Test connection', 'Save']) {
          await expect(dialog.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
        }
      };
      await expectButtonsInView();
      for (const target of [...await dialog.getByRole('alert').all(), dialog.getByRole('switch')]) {
        await target.scrollIntoViewIfNeeded();
        await expect(target).toBeInViewport({ ratio: 1 });
      }
      await expectButtonsInView();
    });

    for (const code of ['unreachable', 'token_rejected', 'certificate_refused']) {
      test(`shows the whole message of a test that ended ${code}`, async ({ page }) => {
        await overrideServerFn(page, 'testProxmoxConnection', { ok: false, code });
        const section = await openProxmoxClusters(page, 'admin', 'none');
        const dialog = await fillNewCluster(page, section);
        await dialog.getByRole('button', { name: 'Test connection' }).click();

        await expect(dialog.locator('[data-slot="alert"]')).toBeInViewport({ ratio: 1 });
        await expect(dialog.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 });
      });
    }
  });
}

test('reports the cluster Test connection reached, then saves with the accepted toast', async ({ page }) => {
  const section = await openProxmoxClusters(page, 'admin', 'none');
  const dialog = await fillNewCluster(page, section);

  await dialog.getByRole('button', { name: 'Test connection' }).click();
  await expect(dialog.getByText('Connected to homelab (Proxmox VE 9.0), 2 nodes.', { exact: true })).toBeVisible();

  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('[data-sonner-toast]', { hasText: 'Proxmox cluster saved. Stats start within a few seconds.' })).toBeVisible();
  await expect(dialog).toBeHidden();
});

test.describe('Test connection failures', () => {
  const cases = [
    ['unreachable', "Couldn't reach pve.lan on port 8006. Check the address and that the port is open from the server running Homelab Manager."],
    ['token_rejected', 'Proxmox rejected the token. Check the token ID and secret.'],
    ['certificate_refused', "Proxmox's certificate isn't trusted. Turn on \"Allow self-signed certificate\" or give Proxmox a trusted certificate."],
  ] as const;

  for (const [code, message] of cases) {
    test(`words a ${code} result for the user`, async ({ page }) => {
      await overrideServerFn(page, 'testProxmoxConnection', { ok: false, code });
      const section = await openProxmoxClusters(page, 'admin', 'none');
      const dialog = await fillNewCluster(page, section);

      await dialog.getByRole('button', { name: 'Test connection' }).click();
      await expect(dialog.getByText(message, { exact: true })).toBeVisible();
    });
  }
});

test('asks before removing a cluster, in the accepted words', async ({ page }) => {
  const section = await openProxmoxClusters(page);

  await section.getByRole('button', { name: 'Remove homelab' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Remove Proxmox cluster' });
  await expect(dialog.getByText('Remove homelab? Its history stays, but no new stats are collected.', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Remove' }).click();
  await expect(dialog).toBeHidden();
});

test('shows a viewer the cluster with every change disabled and the admin-only reason', async ({ page }) => {
  const section = await openProxmoxClusters(page, 'viewer');
  const edit = section.getByRole('button', { name: 'Edit homelab' });

  await expect(edit).toHaveAttribute('aria-disabled', 'true');
  await expect(section.getByRole('button', { name: 'Remove homelab' })).toHaveAttribute('aria-disabled', 'true');
  await edit.hover();
  await expect(page.locator('[data-slot="tooltip-content"]', { hasText: 'Only admins can change Proxmox connections.' })).toBeVisible();
});

test('shows a viewer Add disabled while no cluster is saved', async ({ page }) => {
  const section = await openProxmoxClusters(page, 'viewer', 'none');
  await expect(section.getByRole('button', { name: 'Add cluster' })).toHaveAttribute('aria-disabled', 'true');
});

test('the not-set-up notice links to the Proxmox clusters section of the Hosts page', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __mockProxmoxState: unknown }).__mockProxmoxState = [];
  });
  // Short enough that the Docker hosts and ZFS nodes, once loaded, push the section below the fold.
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto('/proxmox');
  const notice = page.getByRole('alert').filter({ hasText: "Proxmox isn't set up." });
  await expect(notice).toHaveText("Proxmox isn't set up. Add your cluster on the Hosts page, under Proxmox clusters.");
  await notice.getByRole('link', { name: 'Hosts page' }).click();
  await expect(page).toHaveURL(/\/hosts#proxmox$/);
  await expect(page.getByTestId('agent-row-media-server')).toBeAttached();
  await expect(page.getByRole('heading', { name: 'Proxmox clusters' })).toBeInViewport();
});

test('says that the clusters could not be loaded, and shows them by itself once they load', async ({ page }) => {
  await rejectServerFn(page, 'listProxmoxConnections', { code: 'database_away', field: null, message: 'away' });
  await page.goto('/hosts#proxmox');
  const section = page.locator('#proxmox');
  await expect(section.getByText('Could not load the Proxmox clusters. Trying again.', { exact: true })).toBeVisible();

  await acceptServerFns(page);
  await expect(section.getByText('homelab', { exact: true })).toBeVisible({ timeout: 10_000 });
});
