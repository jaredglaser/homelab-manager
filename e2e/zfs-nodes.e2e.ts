import { test, expect, overrideServerFn } from './fixtures';
import type { ZfsNodeState, ZfsNodeSummary } from '@/lib/zfs/node-state';
import { MOCK_HOST_KEY_FINGERPRINT } from '@/lib/mock/functions/zfs.functions';

test.use({ timezoneId: 'UTC' });

const W1 = "Run this on the node as root. It adds a user named hlm that can read your pools but cannot change them, and allows only this app's key to run two read-only ZFS commands.";
const W2 = `Confirm this is pve1's host key: ${MOCK_HOST_KEY_FINGERPRINT} Compare it with the output of the last line of the setup script.`;
const W3 = 'Connected to pve1. Found 2 pools: rpool, tank.';
const W4 = "Can't reach pve1 over SSH on port 22. Showing the last data, from 10:42.";
const W5 = "pve1's host key changed, so collection stopped. If you reinstalled the node, confirm the new key on the Hosts page. If not, something may be impersonating it. Showing the last data, from 10:42.";
const W6 = "pve1 refused the app's key. Run the setup script on the node again. Showing the last data, from 10:42.";
const W6_NO_DATA = "pve1 refused the app's key. Run the setup script on the node again.";
const W7 = 'pve1 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node. Showing the last data, from 10:42.';
const W7_NO_DATA = 'pve1 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node.';
const W8 = 'ZFS is no longer read through the agent. Add this machine as a ZFS node to see its pools.';
const TIMEOUT = 'pve1 stopped answering ZFS reads, so a pool may be suspended or a disk may be hanging. Check zpool status on the node. Showing the last data, from 10:42.';
const READ_FAILED = 'Reading ZFS on pve1 failed. Run the setup script on the node again, then check the worker logs if it keeps failing. Showing the last data, from 10:42.';
const KEY_UNREADABLE = "The app can't read its saved key for pve1, so collection stopped. Check that the worker has the master key the key was saved with. Showing the last data, from 10:42.";
const NO_KEY = 'pve1 has no ed25519 SSH host key, which the app needs. Run ssh-keygen -A on the node as root, then run the setup script again.';
const OPENZFS_OLD = 'pve1 runs OpenZFS 2.2 or older. Reading it needs OpenZFS 2.3 or later (Proxmox VE 9). Showing the last data, from 10:42.';
const PENDING = 'Waiting for the host key to be confirmed. Collection starts after that.';
const NO_POOLS = 'Connected to pve1. Found no pools.';
const REMOVE = "Remove pve1? Collection stops at once and its stored history is kept. To revoke the app's key on the node, run userdel hlm there.";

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

test('adds a ZFS node: setup script, host key confirm, connected', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill('pve1');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByTestId('zfs-setup-intro')).toHaveText(W1);
  await expect(page.getByTestId('zfs-setup-script')).toContainText('restrict,command="/usr/local/libexec/homelab-manager/zfs-read"');
  await page.getByRole('button', { name: 'I ran it, connect' }).click();

  await expect(page.getByTestId('zfs-host-key-confirm')).toHaveText(W2);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByTestId('zfs-node-connected')).toHaveText(W3);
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

for (const [state, message, onHostsPage, command] of [
  ['unreachable', W4, true, null],
  ['host_key_changed', W5, true, null],
  ['key_refused', W6, true, null],
  ['influxdb_missing', W7, true, null],
  ['timeout', TIMEOUT, true, 'zpool status'],
  ['error', READ_FAILED, true, null],
  ['key_unreadable', KEY_UNREADABLE, true, null],
  ['no_ed25519_key', NO_KEY, true, 'ssh-keygen -A'],
  ['openzfs_too_old', OPENZFS_OLD, true, null],
  ['pending', PENDING, true, null],
] as const) {
  test(`shows the ${state} notice on the ZFS page host row${onHostsPage ? ' and the Hosts page' : ''}`, async ({ page }) => {
    await overrideServerFn(page, 'listZfsNodes', [node(state)]);
    await page.goto('/zfs');
    const notice = page.getByTestId('zfs-node-notice-pve1');
    await expect(notice).toHaveText(message);
    if (command) {
      await expect(notice.locator('code')).toHaveText(command);
      await expect(notice.getByRole('button', { name: `Copy ${command}` })).toBeVisible();
    }

    if (onHostsPage) {
      await page.goto('/hosts');
      await expect(notice).toHaveText(message);
      if (command) {
        await expect(notice.locator('code')).toHaveText(command);
        await expect(notice.getByRole('button', { name: `Copy ${command}` })).toBeVisible();
      }
    }
  });
}

for (const [state, message] of [['key_refused', W6_NO_DATA], ['influxdb_missing', W7_NO_DATA]] as const) {
  test(`leaves the last-data line off the ${state} notice of a node that never sent a sample`, async ({ page }) => {
    await overrideServerFn(page, 'listZfsNodes', [node(state, null)]);
    await page.goto('/zfs');
    await expect(page.getByTestId('zfs-node-notice-pve1')).toHaveText(message);
  });
}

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
    version: '0.1.0',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
    agentImageTag: 'latest',
    agentImageDigest: 'sha256:' + 'a'.repeat(64),
    agentOutOfDate: false,
    failure: null,
    checkedAt: new Date().toISOString(),
  }]);
  await page.goto('/hosts');
  await expect(page.getByTestId('agent-zfs-moved-media-server')).toHaveText(W8);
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
  await expect(page.getByTestId('zfs-node-connected')).toHaveText(NO_POOLS);
});

test('says what removing a node does before it removes it', async ({ page }) => {
  await overrideServerFn(page, 'listZfsNodes', [node('ok')]);
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Remove pve1' }).click();
  await expect(page.getByText(REMOVE, { exact: true })).toBeVisible();
  await expect(page.getByText(REMOVE, { exact: true }).locator('code')).toHaveText('userdel hlm');
  await expect(page.getByRole('button', { name: 'Copy userdel hlm' })).toBeVisible();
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
  await expect(page.getByTestId('zfs-node-notice-pve1')).toContainText('Showing the last data, from');

  const pve2 = page.locator('[role="button"]').filter({ hasText: 'pve2' });
  await expect(pve2.getByText('0 pools')).toBeVisible();
  await expect(pve2).not.toHaveAttribute('data-old');
  await expect(page.getByTestId('zfs-node-notice-pve2')).toHaveText("pve2 refused the app's key. Run the setup script on the node again.");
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
  await expect(page.getByTestId('zfs-node-notice-pve1')).toContainText('Reading ZFS on pve1 failed.');
});
