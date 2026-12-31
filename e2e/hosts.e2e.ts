import type { Page } from '@playwright/test';
import { HOST_NAME_MAX_LENGTH } from '@/data/hosts/schemas';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';
import { hostFailureMessage } from '@/lib/errors/host-failure-copy';
import { tlsFailureGuidance, tlsFailureMessage } from '@/lib/errors/tls-failure-copy';
import { ENROLLMENT_RUNNING_MESSAGE, enrollmentRowFeedback, tlsRotatedMessage } from '@/lib/hosts/enrollment-feedback';
import { test, expect, overrideServerFn } from './fixtures';
import { alertPosition } from './form-messages';

const VIEWER_COPY = 'Your role can view but not change things. Ask an operator or admin.';

function host(overrides: Partial<AgentInventoryEntry> = {}): AgentInventoryEntry {
  return {
    id: 1,
    name: 'homeserver',
    agentUrl: 'https://192.168.1.10:9090',
    capabilities: { docker: true },
    status: 'online',
    pending: false,
    version: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    agentImageDigest: 'sha256:' + 'a'.repeat(64),
    agentOutOfDate: false,
    failure: null,
    update: null,
    enrollment: null,
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

const halfSetUp = host({
  id: 3,
  name: 'dev-box',
  agentUrl: '',
  status: 'unknown',
  pending: true,
  version: null,
  agentImage: null,
  agentImageTag: null,
  agentImageDigest: null,
});

async function openHostsAs(page: Page, role: 'viewer' | 'operator' | 'admin') {
  await overrideServerFn(page, 'getSession', { id: 7, email: `${role}@example.com`, name: role, role });
  await page.goto('/hosts');
  await expect(page.getByTestId('agent-row-homeserver')).toBeVisible();
}

test('shows Docker hosts, ZFS nodes and Proxmox clusters, in that order', async ({ page }) => {
  await page.goto('/hosts');
  await expect(page.getByTestId('agent-row-homeserver')).toBeVisible();
  await expect(page.locator('section h2')).toHaveText(['Docker hosts', 'ZFS nodes', 'Proxmox clusters']);
});

test('a viewer sees all three sections with every add, edit and remove control blocked, and the reason on hover', async ({ page }) => {
  await openHostsAs(page, 'viewer');
  await expect(page.locator('section h2')).toHaveText(['Docker hosts', 'ZFS nodes', 'Proxmox clusters']);

  const blocked = [
    'Add Docker host',
    'Update agent on homeserver',
    'Check homeserver',
    'Edit homeserver',
    'Agent keypair of homeserver',
    'Rotate TLS on homeserver',
    'Remove homeserver',
    'Add ZFS node',
    'Edit homelab',
    'Remove homelab',
  ];
  for (const name of blocked) {
    await expect(page.getByRole('button', { name, exact: true }), name).toHaveAttribute('aria-disabled', 'true');
  }

  const add = page.getByRole('button', { name: 'Add Docker host', exact: true });
  await add.hover();
  await expect(page.locator('[data-slot="tooltip-content"]', { hasText: VIEWER_COPY })).toBeVisible();
  await add.click({ force: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('closing Add Docker host after the compose step leaves the form empty for the next host', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add Docker host' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Docker host' });
  await dialog.getByLabel('Host name').fill('dev-box');
  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByText('docker-compose.yml').first()).toBeVisible();

  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole('button', { name: 'Add Docker host' }).click();
  await expect(dialog.getByLabel('Host name')).toHaveValue('');
});

test('a half-set-up host shows as Awaiting enrollment, and Finish setup opens its compose file with its key', async ({ page }) => {
  await overrideServerFn(page, 'listAgentsInventory', [host(), halfSetUp]);
  await page.goto('/hosts');
  const row = page.getByTestId('agent-row-dev-box');
  await expect(row.getByText('Awaiting enrollment', { exact: true })).toBeVisible();
  await expect(row.getByRole('button', { name: 'Rotate TLS on dev-box' })).toHaveCount(0);
  await expect(page.getByTestId('agent-row-homeserver').getByRole('button', { name: 'Finish setup' })).toHaveCount(0);

  await row.getByRole('button', { name: 'Finish setup of dev-box' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Docker host' });
  await expect(dialog.getByText('docker-compose.yml').first()).toBeVisible();
  await expect(dialog.getByTestId('step-host-name')).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Next' }).click();
  await expect(dialog.getByTestId('step-env')).toContainText('mock-public-key-x');

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(row.getByRole('button', { name: 'Finish setup of dev-box' })).toBeVisible();
});

test('Rotate TLS runs in the background: the row says it is enrolling, then shows the result from the live host list', async ({ page }) => {
  await page.goto('/hosts');
  const row = page.getByTestId('agent-row-homeserver');
  const rotate = row.getByRole('button', { name: 'Rotate TLS on homeserver' });
  await rotate.click();
  await expect(row.getByRole('status')).toHaveText(ENROLLMENT_RUNNING_MESSAGE);
  await expect(rotate).toBeDisabled();
  await expect(row.getByRole('button', { name: 'Update agent on homeserver' })).toBeDisabled();

  await expect(row.getByRole('status')).toHaveText(tlsRotatedMessage('https://192.168.1.10:9090'));
  await expect(rotate).toBeEnabled();
});

test('an offline host shows its health text and raw error, next to the plain HTTP question when it waits for one', async ({ page }) => {
  const failure = { code: 'offline', message: 'connect ECONNREFUSED 192.168.1.11:9090' } as const;
  const enrollment = {
    state: 'done',
    at: '2026-12-16T10:00:00.000Z',
    result: { ok: false, code: 'plaintext_confirmation_required', message: 'plain http' },
  } as const;
  await overrideServerFn(page, 'listAgentsInventory', [
    host({ status: 'offline', failure }),
    host({ id: 2, name: 'media-server', status: 'offline', failure, enrollment }),
  ]);
  await page.goto('/hosts');
  for (const name of ['homeserver', 'media-server']) {
    const row = page.getByTestId(`agent-row-${name}`);
    await expect(row.getByText(hostFailureMessage(failure.code), { exact: true })).toBeVisible();
    await expect(row.getByText(failure.message, { exact: true })).toBeVisible();
  }
  await expect(page.getByTestId('agent-row-homeserver').getByRole('status')).toHaveCount(0);
  await expect(page.getByTestId('agent-row-media-server').getByRole('status')).toHaveText(
    enrollmentRowFeedback(enrollment, { pending: false }).message,
  );
});

test('the Add Docker host dialog shows a failed verification with one way to retry, and the row shows it once the dialog is closed', async ({ page }) => {
  await overrideServerFn(page, 'rotateHostTls', { hostId: 3, at: '2026-12-16T10:00:00.000Z', started: true });
  await overrideServerFn(page, 'listAgentsInventory', [host(), halfSetUp]);
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Finish setup of dev-box' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add Docker host' });
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByRole('button', { name: 'Next' }).click();
  await dialog.getByLabel('Agent host or IP').fill('192.168.1.12');
  await dialog.getByRole('button', { name: 'Verify connection' }).click();
  await expect(dialog.getByRole('button', { name: 'Verifying…' })).toBeVisible();
  const failed = { state: 'done', at: '2026-12-16T10:00:20.000Z', result: { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' } } as const;
  await page.evaluate((entries) => {
    (window as unknown as { __mockServerFnOverrides: Record<string, unknown> }).__mockServerFnOverrides.listAgentsInventory = entries;
    // The list is read again when the tab regains focus.
    window.dispatchEvent(new Event('visibilitychange'));
  }, [host(), { ...halfSetUp, enrollment: failed }]);
  await expect(dialog.getByText(tlsFailureGuidance('agent_unreachable').message, { exact: true })).toBeVisible();
  await expect(dialog.getByText('Use Re-run provisioning below.')).toHaveCount(1);
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);

  const line = page.getByTestId('agent-row-dev-box').locator('[role=status]');
  await expect(line).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(line).toHaveText(tlsFailureMessage('agent_unreachable', 'halfSetUpRow'));
});

test('fits every Docker host row at phone width, with no name cut off and no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const rows = [
    host({ name: 'homeserver', agentOutOfDate: true }),
    host({ id: 2, name: 'media-server', status: 'offline', failure: { code: 'offline', message: 'Health check timed out after 5000ms' } }),
    halfSetUp,
    host({ id: 4, name: `rack-${'n'.repeat(HOST_NAME_MAX_LENGTH - 5)}`, version: '0.4.0', agentImageTag: '0.3' }),
  ];
  await overrideServerFn(page, 'listAgentsInventory', rows);
  await page.goto('/hosts');

  for (const { name } of rows) {
    const row = page.getByTestId(`agent-row-${name}`);
    await expect(row).toBeVisible();
    const rowBox = (await row.boundingBox())!;
    for (const button of await row.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.x, `${name} button starts inside its row`).toBeGreaterThanOrEqual(rowBox.x);
      expect(box.x + box.width, `${name} button ends inside its row`).toBeLessThanOrEqual(rowBox.x + rowBox.width);
    }
    const nameText = row.getByText(name, { exact: true });
    const widths = await nameText.evaluate((el) => ({ client: el.clientWidth, scroll: el.scrollWidth }));
    expect(widths.scroll, `${name} name is truncated`).toBeLessThanOrEqual(widths.client);
  }

  for (const anchor of [page.getByTestId('agent-row-dev-box'), page.locator('#proxmox')]) {
    const overflowing = await anchor.evaluate((start) => {
      const wide: string[] = [];
      for (let el: Element | null = start; el; el = el.parentElement) {
        if (el.scrollWidth > el.clientWidth + 1) wide.push(`${el.tagName} ${el.scrollWidth} > ${el.clientWidth}`);
      }
      return wide;
    });
    expect(overflowing).toEqual([]);
  }
});

for (const hash of ['managed-hosts', 'proxmox']) {
  test(`an old link to /settings#${hash} opens Settings at the top, with no error`, async ({ page }) => {
    await page.goto(`/settings#${hash}`);
    await expect(page.getByRole('heading', { name: 'Your preferences' })).toBeInViewport();
    await expect(page.getByText('Something went wrong')).toHaveCount(0);
    await expect(page.locator(`#${hash}`)).toHaveCount(0);
  });
}

async function openRotationWarning(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await overrideServerFn(page, 'getHostPublicJwk', {
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'k'.repeat(43) },
    fingerprint: Array(32).fill('AB').join(':'),
  });
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Agent keypair of homeserver' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('host-fingerprint-display')).toBeAttached();
  await dialog.getByRole('button', { name: 'Rotate keypair' }).click();
  await expect(dialog.getByRole('button', { name: 'Confirm rotation' })).toBeVisible();
  return dialog.locator('[data-slot="dialog-body"]');
}

for (const { width, height, scrolled } of [
  { width: 1280, height: 900, scrolled: false },
  { width: 667, height: 375, scrolled: true },
  { width: 320, height: 568, scrolled: true },
]) {
  test(`the keypair rotation warning is whole in view at ${width}x${height}`, async ({ page }) => {
    expect(await alertPosition(await openRotationWarning(page, width, height))).toEqual({ scrolled, cutOff: 0, sideways: 0 });
  });
}

test('a keypair rotation warning taller than its space shows its start', async ({ page }) => {
  const body = await openRotationWarning(page, 320, 360);
  const { taller, startAt } = await body.evaluate((el) => {
    const shown = el.getBoundingClientRect();
    const alert = el.querySelector('[data-slot="alert"]')!.getBoundingClientRect();
    return { taller: alert.height > shown.height, startAt: Math.round(alert.top - shown.top) };
  });
  expect({ taller, startAt }).toEqual({ taller: true, startAt: 0 });
});
