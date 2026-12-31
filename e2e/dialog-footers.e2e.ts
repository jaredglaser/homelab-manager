import type { Locator, Page } from '@playwright/test';
import { test, expect, overrideServerFn, rejectServerFn, stallServerFn } from './fixtures';
import { openAddDockerHost, openSettingsAsAdmin, openVerifyStep } from './form-messages';

test.use({ viewport: { width: 375, height: 812 } });

async function expectMainButtonFillsItsLine(dialog: Locator): Promise<void> {
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((animation) => animation.finished)));
  const { overflow, mainWidth, freeWidth } = await dialog.evaluate((el) => {
    const footer = el.querySelector('[data-slot$="dialog-footer"]')!;
    const style = getComputedStyle(footer);
    const row = footer.getBoundingClientRect();
    const [start, end] = [row.left + parseFloat(style.paddingLeft), row.right - parseFloat(style.paddingRight)];
    const boxes = [...footer.querySelectorAll('button')].map((button) => button.getBoundingClientRect());
    const main = boxes[boxes.length - 1];
    const before = boxes.slice(0, -1).filter((box) => Math.abs(box.top - main.top) < 1).pop();
    return {
      overflow: [...footer.querySelectorAll('button')].some((button) => {
        const box = button.getBoundingClientRect();
        return box.left < start - 1 || box.right > end + 1 || button.scrollWidth > button.clientWidth;
      }) || row.bottom > window.innerHeight,
      mainWidth: Math.round(main.width),
      freeWidth: Math.round(end - (before ? before.right + parseFloat(style.columnGap) : start)),
    };
  });
  expect(overflow).toBe(false);
  expect(mainWidth).toBe(freeWidth);
}

async function openFromHosts(page: Page, button: string | RegExp): Promise<void> {
  await page.goto('/hosts');
  await page.getByRole('button', { name: button }).first().click();
}

async function openDeleteVariable(page: Page, name = 'OLD_TOKEN'): Promise<void> {
  await overrideServerFn(page, 'getStackVariableValues', { [name]: 'x' });
  await page.goto('/stacks/plex');
  await page.getByRole('tab', { name: 'Secrets' }).click();
  await page.locator('button[aria-label="Delete variable"]:enabled').click();
}

const DIALOGS: Record<string, (page: Page) => Promise<unknown>> = {
  'Edit host': (page) => openFromHosts(page, 'Edit homeserver'),
  'Agent keypair': (page) => openFromHosts(page, 'Agent keypair of homeserver'),
  'Remove host': (page) => openFromHosts(page, 'Remove homeserver'),
  'Add ZFS node': (page) => openFromHosts(page, 'Add ZFS node'),
  'Edit Proxmox cluster': (page) => openFromHosts(page, 'Edit homelab'),
  'Remove Proxmox cluster': (page) => openFromHosts(page, 'Remove homelab'),
  'Generate Git Token': async (page) => {
    await openSettingsAsAdmin(page);
    await page.getByRole('button', { name: 'Generate Token' }).first().click();
  },
  'Create new stack': async (page) => {
    await page.goto('/stacks');
    await page.getByRole('button', { name: 'New stack' }).click();
  },
  Rollback: async (page) => {
    await page.goto('/stacks/plex');
    await page.getByRole('tab', { name: 'Deploys' }).click();
    await page.getByRole('button', { name: 'Rollback', exact: true }).first().click();
  },
  'Delete variable': (page) => openDeleteVariable(page),
};

for (const [name, open] of Object.entries(DIALOGS)) {
  test(`${name}: the main button fills its line and nothing is cut off`, async ({ page }) => {
    await open(page);
    await expectMainButtonFillsItsLine(page.locator('[data-slot$="dialog-content"]'));
  });
}

test('Add Docker host: the main button fills its line on every step', async ({ page }) => {
  const dialog = await openAddDockerHost(page);
  await dialog.getByLabel('Host name').fill('dev-box');
  const next = dialog.getByRole('button', { name: 'Next' });
  for (const shown of ['docker-compose.yml', 'AGENT_TRUSTED_PUBKEY', 'First contact is plain HTTP.']) {
    await expectMainButtonFillsItsLine(dialog);
    await next.click();
    await expect(dialog.getByText(shown).first()).toBeVisible();
  }
  await expect(dialog.getByRole('button', { name: 'Verify connection' })).toBeVisible();
  await expectMainButtonFillsItsLine(dialog);
});

test('a confirm breaks a long name and scrolls it, with its buttons in view', async ({ page }) => {
  const name = 'n'.repeat(1500);
  await overrideServerFn(page, 'listProxmoxConnections', [
    { id: 1, name, address: 'pve.lan', port: 8006, tokenId: 'root@pam!homelab-manager', allowSelfSignedCerts: true },
  ]);
  await openFromHosts(page, `Remove ${name}`);
  const dialog = page.getByRole('alertdialog');
  await expectMainButtonFillsItsLine(dialog);
  const text = dialog.locator('[data-slot="alert-dialog-description"]');
  expect(await text.evaluate((el) => ({ sideways: el.scrollWidth - el.clientWidth, scrolls: el.scrollHeight > el.clientHeight }))).toEqual({ sideways: 0, scrolls: true });
});

test('a confirm shows its error between a long text and its buttons', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await rejectServerFn(page, 'deleteVariable', { code: 'invalid_input', field: null, message: 'refused' });
  await openDeleteVariable(page, 'N'.repeat(1500));
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
  await expectMainButtonFillsItsLine(dialog);
});

const BUSY_CONFIRMS: Record<string, { path: string; trigger: string; stalls: string; press: string; keepsCommands?: boolean }> = {
  'Remove host': { path: '/hosts', trigger: 'Remove homeserver', stalls: 'removeHost', press: 'Remove' },
  'Remove ZFS node': { path: '/hosts', trigger: 'Remove nas01', stalls: 'removeZfsNode', press: 'Remove', keepsCommands: true },
  'Remove Proxmox cluster': { path: '/hosts', trigger: 'Remove homelab', stalls: 'removeProxmoxConnection', press: 'Remove' },
  'Delete variable': { path: '/stacks/plex', trigger: 'Delete variable', stalls: 'deleteVariable', press: 'Delete' },
};

for (const [name, { path, trigger, stalls, press, keepsCommands }] of Object.entries(BUSY_CONFIRMS)) {
  test(`${name}: the keyboard stays in the dialog while it is busy, a failure shows in it, and a second try works`, async ({ page }) => {
    await overrideServerFn(page, 'getStackVariableValues', { OLD_TOKEN: 'x' });
    await page.goto(path);
    if (path !== '/hosts') await page.getByRole('tab', { name: 'Secrets' }).click();
    const opener = page.locator(`button[aria-label="${trigger}"]`);
    const dialog = page.getByRole('alertdialog');
    const confirm = dialog.getByRole('button', { name: press, exact: true });
    const tabToConfirm = async () => {
      await expect(page.locator('[role="alertdialog"] :focus')).toHaveCount(1);
      for (let i = 0; i < 3 && !(await confirm.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
      await expect(confirm).toBeFocused();
    };
    await opener.focus();
    await page.keyboard.press('Enter');
    await tabToConfirm();

    const fail = await stallServerFn(page, stalls, { reject: true });
    await page.keyboard.down('Enter');
    await expect(confirm).toBeDisabled();
    for (const key of ['Tab', 'Shift+Tab', 'Escape']) {
      await page.keyboard.press(key);
      if (keepsCommands) await tabToConfirm();
      await expect(confirm).toBeFocused();
    }
    await page.keyboard.down('Enter');

    await fail('refused');
    await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expectMainButtonFillsItsLine(dialog);
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
    await expect(confirm).toBeFocused();
    const presses = await confirm.evaluateHandle((el) => {
      const seen: Event[] = [];
      el.addEventListener('click', (event) => seen.push(event));
      return seen;
    });
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    expect(await presses.evaluate((seen) => seen.length)).toBe(0);
    const succeed = await stallServerFn(page, stalls);
    await page.keyboard.press('Enter');
    await expect(confirm).toBeDisabled();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(confirm).toBeFocused();
    await succeed({ success: true, removed: true });
    if (keepsCommands) {
      const close = dialog.getByRole('button', { name: 'Close' });
      await expect(close).toBeFocused();
      await expect(dialog.getByTestId('zfs-removal-commands')).toBeVisible();
      await expectMainButtonFillsItsLine(dialog);
      await page.keyboard.up('Enter');
      await page.keyboard.press('Enter');
    }
    await expect(dialog).toBeHidden();
  });
}

async function rowAtEveryWidth(page: Page): Promise<Record<number, number[]>> {
  const rows: Record<number, number[]> = {};
  for (let width = 320; width <= 640; width += 5) {
    await page.setViewportSize({ width, height: 812 });
    rows[width] = await page.locator('[data-slot$="dialog-footer"]').evaluate((footer) => {
      const row = footer.getBoundingClientRect();
      return [row.height, ...[...footer.querySelectorAll('button')].map((button) => button.getBoundingClientRect().top - row.top)].map(Math.round);
    });
  }
  return rows;
}

async function openZfsForm(page: Page): Promise<void> {
  await openFromHosts(page, 'Add ZFS node');
  await page.getByLabel('Name', { exact: true }).fill('pve1');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
}

async function openZfsConnect(page: Page): Promise<void> {
  await openZfsForm(page);
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'I ran it, connect' }).click();
}

const BUSY_ROWS: Record<string, { open: (page: Page) => Promise<unknown>; stalls: string; press: string }> = {
  'Edit host': { open: DIALOGS['Edit host'], stalls: 'updateHost', press: 'Save' },
  'Agent keypair': {
    open: async (page) => {
      await openFromHosts(page, 'Agent keypair of homeserver');
      await page.getByRole('button', { name: 'Rotate keypair' }).click();
    },
    stalls: 'rotateHostKeypair',
    press: 'Confirm rotation',
  },
  'Remove host': { open: DIALOGS['Remove host'], stalls: 'removeHost', press: 'Remove' },
  'Verify connection': { open: (page) => openVerifyStep(page), stalls: 'rotateHostTls', press: 'Verify connection' },
  'Add ZFS node': { open: openZfsForm, stalls: 'createZfsNode', press: 'Next' },
  'ZFS host key': { open: openZfsConnect, stalls: 'confirmZfsNodeHostKey', press: 'Confirm' },
  'ZFS connect again': {
    open: async (page) => {
      await overrideServerFn(page, 'scanZfsNodeHostKey', { ok: false, failure: 'unreachable' });
      await openZfsConnect(page);
    },
    stalls: 'scanZfsNodeHostKey',
    press: 'Try again',
  },
  'Test Proxmox connection': { open: DIALOGS['Edit Proxmox cluster'], stalls: 'testProxmoxConnection', press: 'Test connection' },
  'Generate Git Token': {
    open: async (page) => {
      await DIALOGS['Generate Git Token'](page);
      await page.getByLabel('Token label').fill('laptop');
    },
    stalls: 'createGitToken',
    press: 'Generate',
  },
  'Stack settings': {
    open: async (page) => {
      await page.goto('/stacks/traefik');
      await page.getByRole('button', { name: 'stack settings' }).click();
    },
    stalls: 'updateStackSettings',
    press: 'Save',
  },
  'Delete variable': { open: DIALOGS['Delete variable'], stalls: 'deleteVariable', press: 'Delete' },
  'Save Proxmox cluster': { open: DIALOGS['Edit Proxmox cluster'], stalls: 'saveProxmoxConnection', press: 'Save' },
};

for (const [name, { open, stalls, press }] of Object.entries(BUSY_ROWS)) {
  test(`${name}: the row keeps its lines at every phone width while ${press} runs`, async ({ page }) => {
    await open(page);
    const button = page.locator('[data-slot$="dialog-footer"]').getByRole('button', { name: press, exact: true });
    await expect(button).toBeEnabled();
    const idle = await rowAtEveryWidth(page);
    await stallServerFn(page, stalls);
    await button.click();
    await expect(page.locator('[data-slot$="dialog-content"] [data-slot="spinner"]')).toBeVisible();
    expect(await rowAtEveryWidth(page)).toEqual(idle);
  });
}
