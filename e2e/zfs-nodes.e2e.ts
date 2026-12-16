import { test, expect, overrideServerFn } from './fixtures';
import { AGENT_ZFS_MOVED_MESSAGE, SETUP_SCRIPT_INTRO, connectedMessage, hostKeyConfirmMessage, zfsNodeNotice, type ZfsNodeState, type ZfsNodeSummary } from '@/lib/zfs/node-state';
import { MOCK_HOST_KEY_FINGERPRINT } from '@/lib/mock/functions/zfs.functions';

test.use({ timezoneId: 'UTC' });

const TIME_SLOT = '\u0000';

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function noticeFor(summary: ZfsNodeSummary): RegExp {
  const text = (zfsNodeNotice(summary, () => TIME_SLOT) ?? '').replaceAll('`', '');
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

test('adds a ZFS node: setup script, host key confirm, connected', async ({ page }) => {
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Add ZFS node' }).click();
  await page.getByLabel('Name', { exact: true }).fill('pve1');
  await page.getByLabel('Address', { exact: true }).fill('192.168.1.40');
  await page.getByRole('button', { name: 'Next' }).click();

  await expect(page.getByTestId('zfs-setup-intro')).toHaveText(SETUP_SCRIPT_INTRO);
  await expect(page.getByTestId('zfs-setup-script')).toContainText('restrict,command="/usr/local/libexec/homelab-manager/zfs-read"');
  await page.getByRole('button', { name: 'I ran it, connect' }).click();

  await expect(page.getByTestId('zfs-host-key-confirm')).toHaveText(hostKeyConfirmMessage('pve1', MOCK_HOST_KEY_FINGERPRINT));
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

test('shows a failing node\'s notice on its ZFS page row and its Hosts row, with its command ready to copy', async ({ page }) => {
  const timedOut = node('timeout');
  await overrideServerFn(page, 'listZfsNodes', [timedOut]);
  for (const path of ['/zfs', '/hosts']) {
    await page.goto(path);
    const notice = page.getByTestId('zfs-node-notice-pve1');
    await expect(notice).toHaveText(noticeFor(timedOut));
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

test('says what removing a node does before it removes it', async ({ page }) => {
  await overrideServerFn(page, 'listZfsNodes', [node('ok')]);
  await page.goto('/hosts');
  await page.getByRole('button', { name: 'Remove pve1' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove ZFS node' });
  await expect(dialog.locator('code')).toHaveText('userdel hlm');
  await expect(dialog.getByRole('button', { name: 'Copy userdel hlm' })).toBeVisible();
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
  await expect(page.getByTestId('zfs-node-notice-pve1')).toHaveText(noticeFor({ ...node('influxdb_missing'), lastSuccessAt: stoppedAt }));

  const pve2 = page.locator('[role="button"]').filter({ hasText: 'pve2' });
  await expect(pve2.getByText('0 pools')).toBeVisible();
  await expect(pve2).not.toHaveAttribute('data-old');
  await expect(page.getByTestId('zfs-node-notice-pve2')).toHaveText(noticeFor({ ...node('key_refused', null), name: 'pve2' }));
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
  await expect(page.getByTestId('zfs-node-notice-pve1')).toHaveText(noticeFor({ ...node('error'), lastSuccessAt: stoppedAt }));
});
