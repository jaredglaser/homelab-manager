import { test, expect, overrideServerFn, stallServerFn } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { AGENT_ZFS_MOVED_MESSAGE, connectedMessage, hostKeyConfirmPrompt, hostKeyWhereToFind, setupScriptIntro, zfsNodeNotice, type ZfsNodeState, type ZfsNodeSummary, type ZfsNoticePlace } from '@/lib/zfs/node-state';
import { buildRemovalCommands } from '@/lib/zfs/node-setup-script';
import { WRAP_LINES_LABEL } from '@/components/shared/CodeBlock';
import { MOCK_HOST_KEY_FINGERPRINT } from '@/lib/mock/functions/zfs.functions';

test.use({ timezoneId: 'UTC' });

const TIME_SLOT = '\u0000';

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function noticeFor(summary: ZfsNodeSummary, place: ZfsNoticePlace): RegExp {
  const text = (zfsNodeNotice(summary, () => TIME_SLOT, place) ?? '').replaceAll('`', '');
  return new RegExp(`^${text.split(TIME_SLOT).map(escapeRegExp).join(String.raw`\d{1,2}:\d{2}(?:\s?[AP]M)?`)}$`);
}

function node(state: ZfsNodeState, lastSuccessAt: number | null = Date.UTC(2026, 10, 27, 10, 42)): ZfsNodeSummary {
  return {
    id: 1,
    name: 'pve1',
    address: '192.168.1.30',
    port: 22,
    allowedFrom: null,
    state,
    hostKeyFingerprint: MOCK_HOST_KEY_FINGERPRINT,
    seenHostKeyFingerprint: state === 'host_key_changed' ? 'SHA256:AnotherKeyAnotherKeyAnotherKeyAnotherKeyAno' : null,
    lastSuccessAt,
  };
}

async function expectHostKeyLayout(page: Page, name: string) {
  const confirm = page.getByTestId('zfs-host-key-confirm');
  await expect(confirm.locator(':scope > *')).toHaveText([hostKeyConfirmPrompt(name), MOCK_HOST_KEY_FINGERPRINT, hostKeyWhereToFind(name).replaceAll('`', '')]);
  await expect(confirm.locator('code')).toHaveText('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
}

async function openScriptStep(page: Page, name = 'pve1') {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByTestId('zfs-setup-script')).toBeVisible();
}

function scrollsSideways(locator: Locator): Promise<string[]> {
  return locator.evaluate((start) => {
    const wide: string[] = [];
    for (let el: Element | null = start; el; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1) wide.push(`${el.tagName}.${el.getAttribute('data-slot') ?? el.getAttribute('data-testid') ?? ''} ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return wide;
  });
}

const dialogWidth = async (page: Page) => Math.round((await page.locator('[data-slot="dialog-content"]').boundingBox())!.width);

const fittedDialogWidth = (page: Page): Promise<number> =>
  page.getByTestId('zfs-setup-script').evaluate((pre) => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    probe.style.font = getComputedStyle(pre).font;
    probe.textContent = pre.textContent;
    document.body.append(probe);
    const longestLine = probe.getBoundingClientRect().width;
    probe.remove();
    const box = getComputedStyle(pre);
    const body = getComputedStyle(pre.closest('[data-slot="dialog-body"]')!);
    const sides = (style: CSSStyleDeclaration, prop: string) => parseFloat(style.getPropertyValue(`${prop}-left`)) + parseFloat(style.getPropertyValue(`${prop}-right`));
    return Math.round(longestLine + sides(box, 'padding') + parseFloat(box.borderLeftWidth) + parseFloat(box.borderRightWidth) + sides(body, 'padding'));
  });

test('adds a ZFS node: setup script, host key confirm, connected', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill('pve1');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByTestId('zfs-setup-intro')).toHaveText(setupScriptIntro('pve1'));
  await expect(page.getByTestId('zfs-setup-script')).toContainText('restrict,command="/usr/local/libexec/homelab-manager/zfs-read"');
  await page.getByRole('button', { name: 'I ran it, connect' }).click();

  await expectHostKeyLayout(page, 'pve1');
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByTestId('zfs-node-connected')).toHaveText(connectedMessage('pve1', ['rpool', 'tank']));
});

for (const width of [390, 1200]) {
  test(`puts Copy above the setup script at ${width} px, not over it`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/hosts');
    await page.getByRole('button', { name: 'Add ZFS node' }).click();
    await page.getByLabel('Name', { exact: true }).fill('pve1');
    await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
    await page.getByRole('button', { name: 'Next' }).click();
    const script = page.getByTestId('zfs-setup-script');
    await expect(script).toBeVisible();
    const copyBox = (await page.getByRole('button', { name: 'Copy setup script' }).boundingBox())!;
    const scriptBox = (await script.boundingBox())!;
    expect(copyBox.y + copyBox.height).toBeLessThanOrEqual(scriptBox.y);
  });
}

for (const width of [1366, 1440, 1920]) {
  test(`fits the dialog to the script's longest line at ${width} px, with or without wrap, and narrows it again for the host key`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openScriptStep(page, 'n'.repeat(100));
    const script = page.getByTestId('zfs-setup-script');
    expect(await scrollsSideways(script)).toEqual([]);
    expect(await dialogWidth(page)).toBe(await fittedDialogWidth(page));
    await page.getByRole('button', { name: WRAP_LINES_LABEL }).click();
    await expect(page.getByRole('button', { name: WRAP_LINES_LABEL })).toHaveAttribute('aria-pressed', 'true');
    expect(await dialogWidth(page)).toBe(await fittedDialogWidth(page));
    await page.getByRole('button', { name: 'I ran it, connect' }).click();
    await expect(page.getByTestId('zfs-host-key-confirm')).toBeVisible();
    expect(await dialogWidth(page)).toBe(672);
  });
}

test('shows the setup script from the Hosts page at the same width, with the wrap switch off', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto('/hosts');
  await page.getByRole('button', { name: /^Show setup script for / }).first().click();
  const script = page.getByTestId('zfs-setup-script');
  await expect(script).toContainText("sh <<'HLM_SETUP'");
  expect(await scrollsSideways(script)).toEqual([]);
  expect(await dialogWidth(page)).toBe(await fittedDialogWidth(page));
  await expect(page.getByRole('button', { name: WRAP_LINES_LABEL })).toHaveAttribute('aria-pressed', 'false');
});

test('puts the wrap switch beside Copy above the script, off, with its name in a tooltip', async ({ page }) => {
  await openScriptStep(page);
  const wrap = page.getByRole('button', { name: WRAP_LINES_LABEL });
  const copy = page.getByRole('button', { name: 'Copy setup script' });
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await expect(wrap.locator('svg.lucide-text-wrap')).toBeVisible();
  const [wrapBox, copyBox, scriptBox] = await Promise.all([wrap.boundingBox(), copy.boundingBox(), page.getByTestId('zfs-setup-script').boundingBox()]);
  expect(Math.abs(wrapBox!.y - copyBox!.y)).toBeLessThan(2);
  expect(wrapBox!.x + wrapBox!.width).toBeLessThanOrEqual(copyBox!.x + 1);
  expect(wrapBox!.y + wrapBox!.height).toBeLessThanOrEqual(scriptBox!.y);
  await wrap.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(WRAP_LINES_LABEL);
});

test('on a phone, fits the dialog to the screen and scrolls the script sideways inside its box only', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openScriptStep(page);
  const box = (await page.locator('[data-slot="dialog-content"]').boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  const script = page.getByTestId('zfs-setup-script');
  expect(await scrollsSideways(script)).toEqual([expect.stringMatching(/^PRE\.zfs-setup-script /)]);
  for (const name of [WRAP_LINES_LABEL, 'Copy setup script']) {
    const button = (await page.getByRole('button', { name }).boundingBox())!;
    expect(button.x).toBeGreaterThanOrEqual(box.x);
    expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
  }
});

test('with Wrap lines on, wraps long lines inside the box, and Copy still copies the exact text', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 390, height: 844 });
  await openScriptStep(page);
  const script = page.getByTestId('zfs-setup-script');
  await page.getByRole('button', { name: WRAP_LINES_LABEL }).click();
  await expect(page.getByRole('button', { name: WRAP_LINES_LABEL })).toHaveAttribute('aria-pressed', 'true');
  expect(await scrollsSideways(script)).toEqual([]);
  await page.getByRole('button', { name: 'Copy setup script' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toBe(await script.evaluate((el) => el.textContent));
  expect(copied.startsWith("sh <<'HLM_SETUP'\n{\n")).toBe(true);
  expect(copied.endsWith('} </dev/null\nHLM_SETUP\n')).toBe(true);
});

test('on a phone, wraps the fingerprint inside its block on the host key step', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await openScriptStep(page);
  await page.getByRole('button', { name: 'I ran it, connect' }).click();
  const fingerprint = page.getByTestId('zfs-host-key-fingerprint');
  await expect(fingerprint).toHaveText(MOCK_HOST_KEY_FINGERPRINT);
  expect(await scrollsSideways(fingerprint)).toEqual([]);
  const box = (await page.locator('[data-slot="dialog-content"]').boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(320);
});

test('shows a failing node\'s notice on its ZFS page row and its Hosts row, with its command ready to copy', async ({ page }) => {
  const timedOut = node('timeout');
  await overrideServerFn(page, 'listZfsNodes', [timedOut]);
  for (const [path, place] of [['/zfs', 'zfs-page'], ['/hosts', 'hosts-row']] as const) {
    await page.goto(path);
    const notice = page.getByTestId('zfs-node-notice-pve1');
    await expect(notice).toHaveText(noticeFor(timedOut, place));
    await expect(notice.locator('code')).toHaveText('zpool status');
    await expect(notice.getByRole('button', { name: 'Copy zpool status' })).toBeVisible();
  }
});

test('fits every node row at phone width, with each button inside its row and no sideways scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const states: ZfsNodeState[] = ['pending', 'host_key_changed', 'ok'];
  await overrideServerFn(page, 'listZfsNodes', states.map((state, index) => ({
    ...node(state),
    id: index + 1,
    name: `pve-${state}`,
    hostKeyFingerprint: state === 'pending' ? null : MOCK_HOST_KEY_FINGERPRINT,
  })));
  await page.goto('/hosts');
  for (const state of states) {
    const row = page.getByTestId(`zfs-node-row-pve-${state}`);
    await expect(row).toBeVisible();
    const rowBox = (await row.boundingBox())!;
    for (const button of await row.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(rowBox.x);
      expect(box.x + box.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
    }
  }
  const overflowing = await page.getByTestId('zfs-node-row-pve-host_key_changed').evaluate((row) => {
    const wide: string[] = [];
    for (let el: Element | null = row; el; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1) wide.push(`${el.tagName} ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return wide;
  });
  expect(overflowing).toEqual([]);
});

test('keeps Remove on the line of Setup script when a row with a long name and IPv6 address wraps at phone width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const states: ZfsNodeState[] = ['pending', 'host_key_changed', 'ok'];
  const name = (state: ZfsNodeState) => `pve-${state}-with-a-really-long-node-name`;
  await overrideServerFn(page, 'listZfsNodes', states.map((state, index) => ({
    ...node(state),
    id: index + 1,
    name: name(state),
    address: '2001:0db8:85a3:0000:0000:8a2e:0370:7334',
    hostKeyFingerprint: state === 'pending' ? null : MOCK_HOST_KEY_FINGERPRINT,
  })));
  await page.goto('/hosts');
  for (const state of states) {
    const row = page.getByTestId(`zfs-node-row-${name(state)}`);
    await expect(row).toBeVisible();
    const remove = (await row.getByRole('button', { name: `Remove ${name(state)}` }).boundingBox())!;
    const script = (await row.getByRole('button', { name: `Show setup script for ${name(state)}` }).boundingBox())!;
    expect({ state, removeTop: remove.y }).toEqual({ state, removeTop: script.y });
  }
});

test('tells the user to add a ZFS node for an agent that still has ZFS turned on', async ({ page }) => {
  await overrideServerFn(page, 'listAgentsInventory', [{
    id: 2,
    name: 'media-server',
    agentUrl: 'https://192.168.1.20:9090',
    capabilities: { docker: true, zfs: true },
    status: 'online',
    pending: false,
    version: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    agentImageDigest: 'sha256:' + 'a'.repeat(64),
    agentOutOfDate: false,
    failure: null,
    checkedAt: new Date().toISOString(),
  }]);
  await page.goto('/hosts');
  await expect(page.getByTestId('agent-zfs-moved-media-server')).toHaveText(AGENT_ZFS_MOVED_MESSAGE);
});

test('reports a node with no pools on the verify step', async ({ page }) => {
  await overrideServerFn(page, 'confirmZfsNodeHostKey', { ok: true, pools: [] });
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill('pve1');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByRole('button', { name: 'I ran it, connect' }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByTestId('zfs-node-connected')).toHaveText(connectedMessage('pve1', []));
});

test('on a phone, wraps a long node name and pool name in the connect dialog', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const name = 'n'.repeat(100);
  const pools = ['p'.repeat(200)];
  await overrideServerFn(page, 'confirmZfsNodeHostKey', { ok: true, pools });
  await openScriptStep(page, name);
  await page.getByRole('button', { name: 'I ran it, connect' }).click();
  await expectHostKeyLayout(page, name);
  expect(await scrollsSideways(page.getByTestId('zfs-host-key-confirm'))).toEqual([]);

  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  const connected = page.getByTestId('zfs-node-connected');
  await expect(connected).toHaveText(connectedMessage(name, pools));
  expect(await scrollsSideways(connected)).toEqual([]);
});

test('on a phone, wraps a long pool name in the result of a check in the node row', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const pools = ['p'.repeat(200)];
  await overrideServerFn(page, 'listZfsNodes', [node('ok')]);
  await overrideServerFn(page, 'verifyZfsNode', { ok: true, pools });
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Check pve1 again' }).click();
  const result = page.getByTestId('zfs-node-row-pve1').getByRole('status');
  await expect(result).toHaveText(connectedMessage('pve1', pools));
  expect(await scrollsSideways(result)).toEqual([]);
});

test('tells the user what to press after the setup script when a node refused the key', async ({ page }) => {
  await overrideServerFn(page, 'listZfsNodes', [{ ...node('key_refused', null), name: 'pve' }]);
  await page.goto('/hosts');
  await expect(page.getByTestId('zfs-node-notice-pve')).toHaveText("pve refused the app's key. Run the setup script on the node, then press Check.");
  await expect(page.getByRole('button', { name: 'Check pve again' })).toBeVisible();
});

for (const [label, lastSuccessAt] of [['with last data', undefined], ['with no data yet', null]] as const) {
  test(`shows one line after a Check that finds the same failure, ${label}`, async ({ page }) => {
    const refused = node('key_refused', lastSuccessAt);
    await overrideServerFn(page, 'listZfsNodes', [refused]);
    await overrideServerFn(page, 'verifyZfsNode', { ok: false, failure: 'key_refused', fingerprint: null });
    await page.goto('/hosts');
    const row = page.getByTestId('zfs-node-row-pve1');
    await expect(row.getByText("refused the app's key")).toHaveCount(1);
    await page.getByRole('button', { name: 'Check pve1 again' }).click();
    await expect(row.getByRole('status')).toHaveText(noticeFor(refused, 'hosts-row'));
    await expect(row.getByText("refused the app's key")).toHaveCount(1);
  });
}

for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 667 }, { width: 320, height: 568 }]) {
  test(`says what removing a node does and gives the commands for the node at ${viewport.width}x${viewport.height}`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize(viewport);
    await overrideServerFn(page, 'listZfsNodes', [{ ...node('ok'), name: 'pve' }]);
    await page.goto('/hosts');
    await page.getByRole('button', { name: 'Remove pve' }).click();
    const dialog = page.getByRole('alertdialog', { name: 'Remove ZFS node' });
    await expect(dialog.locator('[data-slot="alert-dialog-description"]')).toHaveText(
      "Remove pve? Collection stops at once and its stored history is kept. To remove the app's access from the node as well, run these commands there as root after the removal:",
    );
    for (const name of ['Cancel', 'Remove']) await expect(dialog.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    const commands = dialog.getByTestId('zfs-removal-commands');
    expect(await scrollsSideways(commands)).toEqual([expect.stringMatching(/^PRE\.zfs-removal-commands /)]);
    await dialog.getByRole('button', { name: 'Copy removal commands' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(buildRemovalCommands());
    await commands.scrollIntoViewIfNeeded();
    await expect(commands).toBeInViewport();
  });
}

test('keeps the removal commands when Remove is double clicked slowly', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await overrideServerFn(page, 'listZfsNodes', [node('ok')]);
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Remove pve1' }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Remove ZFS node' });
  await dialog.getByRole('button', { name: 'Remove', exact: true }).dblclick({ delay: 200 });
  const close = dialog.getByRole('button', { name: 'Close' });
  await expect(close).toBeVisible();
  await expect(dialog.getByTestId('zfs-removal-commands')).toBeVisible();
  await expect(dialog).not.toHaveAttribute('data-closed');
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
});

function tankHistory(host: string) {
  const now = Date.now();
  return Array.from({ length: 30 }, (_, index) => ({
    time: now - (30 - index) * 1000,
    host,
    pool: 'tank',
    entity: 'tank',
    entity_type: 'pool',
    indent: 0,
    capacity_alloc: 1e12,
    capacity_free: 3e12,
    read_ops_per_sec: 10,
    write_ops_per_sec: 5,
    read_bytes_per_sec: 4096,
    write_bytes_per_sec: 2048,
    utilization_percent: null,
  }));
}

test('drops a removed node off the ZFS page, with its pools and charts', async ({ page }) => {
  await overrideServerFn(page, 'listZfsNodes', [{ ...node('ok'), name: 'pve1' }]);
  await overrideServerFn(page, 'getHistoricalZFSStats', [...tankHistory('pve1'), ...tankHistory('pve2')]);
  await page.goto('/zfs');

  await expect(page.locator('[role="button"]').filter({ hasText: 'pve1' }).getByText('1 pool')).toBeVisible();
  await expect(page.getByText('Pool I/O Speed')).toBeVisible();
  await expect(page.getByText('tank', { exact: true }).last()).toBeVisible();
  await expect(page.getByText('pve2', { exact: true })).toHaveCount(0);
  await expect(page.getByText('pve2/tank', { exact: true })).toHaveCount(0);
  await expect(page.getByText('nas01', { exact: true })).toHaveCount(0);
});

test('keeps the last sample of a node that stopped two minutes ago, muted, under its notice', async ({ page }) => {
  const stoppedAt = Date.now() - 120_000;
  await overrideServerFn(page, 'listZfsNodes', [
    { ...node('influxdb_missing'), lastSuccessAt: stoppedAt },
    { ...node('key_refused', null), id: 2, name: 'pve2' },
  ]);
  await overrideServerFn(page, 'getHistoricalZFSStats', []);
  await overrideServerFn(page, 'getZfsLastSample', [{ ...tankHistory('pve1')[0], time: stoppedAt }]);
  await page.goto('/zfs');

  const pve1 = page.locator('[role="button"]').filter({ hasText: 'pve1' });
  await expect(pve1.getByText('1 pool')).toBeVisible();
  await expect(pve1).toHaveAttribute('data-old', 'true');
  await expect(pve1).toContainText('ops/s');
  const pools = page.getByTestId('zfs-pools-pve1');
  await expect(pools).toHaveAttribute('data-old', 'true');
  await expect(pools.getByText('tank', { exact: true })).toBeVisible();
  await expect(pools).toContainText('10ops/s');
  await expect(page.getByTestId('zfs-node-notice-pve1')).toHaveText(noticeFor({ ...node('influxdb_missing'), lastSuccessAt: stoppedAt }, 'zfs-page'));

  const pve2 = page.locator('[role="button"]').filter({ hasText: 'pve2' });
  await expect(pve2.getByText('0 pools')).toBeVisible();
  await expect(pve2).not.toHaveAttribute('data-old');
  await expect(page.getByTestId('zfs-node-notice-pve2')).toHaveText(noticeFor({ ...node('key_refused', null), name: 'pve2' }, 'zfs-page'));
});

test('shows the last sample of a node in error, not the rows without rates it keeps writing', async ({ page }) => {
  const stoppedAt = Date.now() - 150_000;
  const blankRows = tankHistory('pve1').map((row) => ({ ...row, read_ops_per_sec: null, write_ops_per_sec: null, read_bytes_per_sec: null, write_bytes_per_sec: null }));
  await overrideServerFn(page, 'listZfsNodes', [{ ...node('error'), lastSuccessAt: stoppedAt }]);
  await overrideServerFn(page, 'getHistoricalZFSStats', blankRows);
  await overrideServerFn(page, 'getZfsLastSample', [{ ...tankHistory('pve1')[0], time: stoppedAt }]);
  await page.goto('/zfs');

  const pools = page.getByTestId('zfs-pools-pve1');
  await expect(pools).toHaveAttribute('data-old', 'true');
  await expect(pools).toContainText('10ops/s');
  await expect(page.getByTestId('zfs-node-notice-pve1')).toHaveText(noticeFor({ ...node('error'), lastSuccessAt: stoppedAt }, 'zfs-page'));
});

const HOST_KEY = { ok: true, fingerprint: MOCK_HOST_KEY_FINGERPRINT, confirmed: false };
const KEYBOARD_STEPS = [
  { press: 'Try again', scan: { ok: false, failure: 'unreachable' }, stalls: 'scanZfsNodeHostKey', answer: HOST_KEY, then: 'Confirm' },
  { press: 'Confirm', scan: HOST_KEY, stalls: 'confirmZfsNodeHostKey', answer: { ok: true, pools: ['tank'] }, then: 'Done' },
  { press: 'Connect', scan: { ...HOST_KEY, confirmed: true }, stalls: 'confirmZfsNodeHostKey', answer: { ok: false, failure: 'unreachable', fingerprint: null }, then: 'Try again' },
];

for (const { press, scan, stalls, answer, then } of KEYBOARD_STEPS) {
  test(`Enter held on ${press} keeps focus in the dialog and does not press ${then}`, async ({ page }) => {
    await overrideServerFn(page, 'scanZfsNodeHostKey', scan);
    await openScriptStep(page);
    await page.getByRole('button', { name: 'I ran it, connect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add ZFS node' });
    const button = dialog.getByRole('button', { name: press, exact: true });
    const focusInDialog = page.locator('[role="dialog"]:focus, [role="dialog"] :focus');
    await expect(button).toBeEnabled();
    const finish = await stallServerFn(page, stalls);

    await button.focus();
    await page.keyboard.down('Enter');
    await expect(button).toBeDisabled();
    await page.keyboard.down('Enter');
    await expect(focusInDialog).toHaveCount(1);
    await finish(answer);
    const next = dialog.getByRole('button', { name: then, exact: true });
    await expect(next).toBeEnabled();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(next).toBeEnabled();
    await expect(focusInDialog).toHaveCount(1);
  });
}
