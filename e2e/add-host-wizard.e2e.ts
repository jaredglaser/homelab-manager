import type { Locator, Page } from '@playwright/test';
import { test, expect, overrideServerFn, rejectServerFn } from './fixtures';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';
import { openAddDockerHost, openSettingsAsAdmin, registerFormMessageTests } from './form-messages';

function offsetWithinStep(button: Locator, stepTestId: string): Promise<number> {
  return button.evaluate(
    (el, id) => el.getBoundingClientRect().top - document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().top,
    stepTestId,
  );
}

test('the Configuration note keeps the variable name inside its sentence', async ({ page }) => {
  await openAddDockerHost(page);
  await page.getByLabel('Host name').fill('dev-box');
  const next = page.getByRole('button', { name: 'Next' });
  await next.click();
  await expect(page.getByText('docker-compose.yml').first()).toBeVisible();
  await next.click();

  const name = page.getByTestId('step-env').getByRole('alert').locator('code');
  await expect(name).toHaveText('AGENT_TRUSTED_PUBKEY');
  const followsItsSentence = await name.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.previousSibling as Node);
    const lines = range.getClientRects();
    const before = lines[lines.length - 1];
    const own = el.getBoundingClientRect();
    return Math.abs(before.top - own.top) < own.height / 2 && own.left >= before.right - 1;
  });
  expect(followsItsSentence).toBe(true);
});

test.describe('the messages from each button', () => {
  registerFormMessageTests({ demo: false });
});

test('a message under a field does not move the wizard buttons', async ({ page }) => {
  await openAddDockerHost(page);
  const name = page.getByLabel('Host name');
  await expect(name).toBeVisible();

  const close = page.getByRole('button', { name: 'Close' });
  const before = await offsetWithinStep(close, 'step-host-name');
  await name.fill('my host');
  await name.blur();
  await expect(page.getByText('Use only letters, numbers, hyphens and underscores. Spaces are not allowed.')).toBeVisible();
  expect(await offsetWithinStep(close, 'step-host-name')).toBe(before);
});

test('a host name the server says is taken returns the wizard to the name, clears on an edit, and is sent again from Next', async ({ page }) => {
  await rejectServerFn(page, 'createPendingHost', {
    code: 'name_taken',
    field: 'name',
    message: 'A host named "dev-box" already exists. Choose another name.',
  });
  await openAddDockerHost(page);
  const name = page.getByLabel('Host name');
  const next = page.getByRole('button', { name: 'Next' });
  const taken = page.getByTestId('step-host-name').getByRole('alert');
  await name.fill('dev-box');
  await next.click();

  await expect(taken).toHaveText('A host with this name already exists. Choose another name.');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toBeFocused();

  await name.press('End');
  await name.pressSequentially('-2');
  await expect(taken).toHaveCount(0);
  await expect(name).toBeFocused();

  await name.press('Backspace');
  await name.press('Backspace');
  await next.click();
  await expect(taken).toHaveText('A host with this name already exists. Choose another name.');
  await expect(name).toHaveValue('dev-box');
});

async function failVerify(page: Page, code: 'pin_missing' | 'internal_error', message: string): Promise<Locator> {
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
    enrollment: { state: 'done', at: '2099-01-01T00:00:00.000Z', result: { ok: false, code, message } },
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
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Agent host or IP').fill('192.168.1.50');
  await dialog.getByRole('button', { name: 'Verify connection' }).click();
  await expect(dialog.getByRole('button', { name: 'Re-run provisioning' })).toBeEnabled();
  return dialog.locator('[data-slot="dialog-body"]');
}

/** How far the body has scrolled, and how far the failure sticks out of what the body shows. */
function failurePosition(body: Locator) {
  return body.evaluate((el) => {
    const shown = el.getBoundingClientRect();
    const failure = el.querySelector('[data-slot="alert"]')!.getBoundingClientRect();
    return {
      scrolled: el.scrollTop > 0,
      cutOff: Math.max(0, Math.ceil(shown.top - failure.top - 0.5), Math.ceil(failure.bottom - shown.bottom - 0.5)),
      sideways: el.scrollWidth - el.clientWidth,
    };
  });
}

test('a Verify failure that already fits does not scroll the dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  expect(await failurePosition(await failVerify(page, 'pin_missing', 'no pin'))).toEqual({ scrolled: false, cutOff: 0, sideways: 0 });
});

test.describe('at phone width', () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test('a Verify failure scrolls into view whole', async ({ page }) => {
    expect(await failurePosition(await failVerify(page, 'pin_missing', 'no pin'))).toEqual({ scrolled: true, cutOff: 0, sideways: 0 });
  });

  test('an agent error without spaces wraps inside the dialog and the host row', async ({ page }) => {
    const body = await failVerify(page, 'internal_error', 'x'.repeat(400));
    expect((await failurePosition(body)).sideways).toBe(0);
    await page.keyboard.press('Escape');
    const row = page.getByTestId('agent-row-dev-box');
    await expect(row.getByRole('status')).toContainText('x'.repeat(400));
    expect(await row.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  });

  async function expectStill(page: Page, button: Locator, press: () => Promise<void>, message: string, within?: string) {
    const top = () => within
      ? offsetWithinStep(button, within)
      : button.evaluate((el) => el.getBoundingClientRect().top);
    const left = () => button.evaluate((el) => el.getBoundingClientRect().left);
    // A dialog scales in on open, so its buttons only hold still once that has finished.
    if (!within) await page.getByRole('dialog').evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    const before = [await top(), await left()];
    await press();
    await expect(page.getByRole('alert').filter({ hasText: message }).first()).toBeVisible();
    expect([await top(), await left()]).toEqual(before);
  }

  test('the wizard buttons stay put when Next shows the name message', async ({ page }) => {
    await openAddDockerHost(page);
    const next = page.getByRole('button', { name: 'Next' });
    await expectStill(page, next, () => next.click(), 'Enter a name for this host.', 'step-host-name');
  });

  test('Verify connection stays put when it shows the agent messages', async ({ page }) => {
    await openAddDockerHost(page);
    await page.getByLabel('Host name').fill('dev-box');
    const next = page.getByRole('button', { name: 'Next' });
    await next.click();
    await expect(page.getByText('docker-compose.yml').first()).toBeVisible();
    await next.click();
    await next.click();
    await page.getByLabel('Agent port').fill('');
    const verify = page.getByRole('button', { name: 'Verify connection' });
    await expectStill(page, verify, () => verify.click(), 'Enter a port from 1 to 65535.', 'step-verify');
  });

  test('the Create Stack buttons stay put when the name message shows', async ({ page }) => {
    await page.goto('/stacks');
    await page.getByRole('button', { name: 'New stack' }).click();
    const create = page.getByRole('dialog').getByRole('button', { name: 'Create Stack' });
    await expectStill(page, create, () => create.click(), 'Enter a name for this stack.');
  });

  test('the Edit host buttons stay put when the URL message shows', async ({ page }) => {
    await page.goto('/hosts');
    await page.getByRole('button', { name: 'Edit homeserver', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Edit agent URL').fill('');
    const save = dialog.getByRole('button', { name: 'Save' });
    await expectStill(page, save, () => save.click(), 'Enter the full agent URL, such as https://192.168.1.10:9090.');
  });

  test('the Generate Git Token buttons stay put when the label message shows', async ({ page }) => {
    await openSettingsAsAdmin(page);
    await page.getByRole('button', { name: 'Generate Token' }).first().click();
    const generate = page.getByRole('dialog').getByRole('button', { name: 'Generate' });
    await expectStill(page, generate, () => generate.click(), 'Enter a label for this token.');
  });
});
