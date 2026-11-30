import type { Locator, Page } from '@playwright/test';
import { test, expect, rejectServerFn } from './fixtures';
import { openSettingsAsAdmin, registerFormMessageTests } from './form-messages';

// Read in one call and from the step's own top, because the cards above the wizard are still loading and move all of it.
function offsetWithinStep(button: Locator, stepTestId: string): Promise<number> {
  return button.evaluate(
    (el, id) => el.getBoundingClientRect().top - document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().top,
    stepTestId,
  );
}

test('the Configuration note keeps the variable name inside its sentence', async ({ page }) => {
  await page.goto('/settings');
  await page.getByLabel('Host Name').fill('dev-box');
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
  await page.goto('/settings');
  await page.getByLabel('Host Name').fill('dev-box');
  await page.getByLabel('ZFS capability').click();
  await page.getByRole('button', { name: 'Next' }).click();
  const uid = page.getByLabel('ZFS user ID');
  await expect(uid).toBeVisible();

  const back = page.getByRole('button', { name: 'Back' });
  const before = await offsetWithinStep(back, 'step-zfs-setup');
  await uid.focus();
  await uid.blur();
  await expect(page.getByText('Enter the number after uid= in the command output.')).toBeVisible();
  expect(await offsetWithinStep(back, 'step-zfs-setup')).toBe(before);
});

test('a host name the server says is taken returns the wizard to the name, clears on an edit, and is sent again from Next', async ({ page }) => {
  await rejectServerFn(page, 'createPendingHost', {
    code: 'name_taken',
    field: 'name',
    message: 'A host named "dev-box" already exists. Choose another name.',
  });
  await page.goto('/settings');
  const name = page.getByLabel('Host Name');
  const next = page.getByRole('button', { name: 'Next' });
  const taken = page.getByTestId('step-capabilities').getByRole('alert');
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

test.describe('at phone width', () => {
  test.use({ viewport: { width: 375, height: 812 } });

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
    await page.goto('/settings');
    const next = page.getByRole('button', { name: 'Next' });
    await expectStill(page, next, () => next.click(), 'Enter a name for this host.', 'step-capabilities');
  });

  test('the wizard buttons stay put when Next shows the capability message', async ({ page }) => {
    await page.goto('/settings');
    await page.getByLabel('Host Name').fill('dev-box');
    await page.getByLabel('Docker capability').click();
    const next = page.getByRole('button', { name: 'Next' });
    await expectStill(page, next, () => next.click(), 'Select at least one capability.', 'step-capabilities');
  });

  test('the wizard buttons stay put when Next shows the ZFS id messages', async ({ page }) => {
    await page.goto('/settings');
    await page.getByLabel('Host Name').fill('dev-box');
    await page.getByLabel('ZFS capability').click();
    const next = page.getByRole('button', { name: 'Next' });
    await next.click();
    await expect(page.getByTestId('step-zfs-setup')).toBeVisible();
    await expectStill(page, next, () => next.click(), 'Enter the number after docker:x: in the output of getent group docker.', 'step-zfs-setup');
  });

  test('Verify Connection stays put when it shows the agent messages', async ({ page }) => {
    await page.goto('/settings');
    await page.getByLabel('Host Name').fill('dev-box');
    const next = page.getByRole('button', { name: 'Next' });
    await next.click();
    await expect(page.getByText('docker-compose.yml').first()).toBeVisible();
    await next.click();
    await next.click();
    await page.getByLabel('Agent port').fill('');
    const verify = page.getByRole('button', { name: 'Verify Connection' });
    await expectStill(page, verify, () => verify.click(), 'Enter a port from 1 to 65535.', 'step-verify');
  });

  test('the Create Stack buttons stay put when the name message shows', async ({ page }) => {
    await page.goto('/stacks');
    await page.getByRole('button', { name: 'New stack' }).click();
    const create = page.getByRole('dialog').getByRole('button', { name: 'Create Stack' });
    await expectStill(page, create, () => create.click(), 'Enter a name for this stack.');
  });

  test('the Edit Host buttons stay put when the URL message shows', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('button', { name: 'edit host' }).first().click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Edit Agent URL').fill('');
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
