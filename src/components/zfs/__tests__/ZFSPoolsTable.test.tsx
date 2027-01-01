import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import ZFSPoolsTable from '../ZFSPoolsTable';
import type { ZFSStatsRow } from '@/types/zfs';

function poolRow(host: string, pool: string, entity = pool, entityType: ZFSStatsRow['entity_type'] = 'pool', indent = 0): ZFSStatsRow {
  return {
    time: 1000,
    host,
    pool,
    entity,
    entity_type: entityType,
    indent,
    capacity_alloc: 100,
    capacity_free: 900,
    read_ops_per_sec: 1,
    write_ops_per_sec: 1,
    read_bytes_per_sec: 1,
    write_bytes_per_sec: 1,
    utilization_percent: 10,
    state: 'ONLINE',
  };
}

describe('ZFSPoolsTable node notices', () => {
  it('shows a node notice above its last data, and gives a node with no data a row of its own', () => {
    const rows = [poolRow('pve1', 'rpool'), poolRow('pve2', 'rpool')];
    const notices = new Map([
      ['pve1', "Can't reach pve1 over SSH on port 22. Showing the last data, from 10:42."],
      ['pve3', 'pve3 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node.'],
    ]);
    render(
      <ZFSPoolsTable
        latestByEntity={new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))}
        hasData
        isConnected
        error={null}
        isStale={false}
        nodeNotices={notices}
      />,
    );

    expect(screen.getByTestId('zfs-node-notice-pve1').textContent).toBe(notices.get('pve1')!);
    expect(screen.getByTestId('zfs-node-notice-pve3').textContent).toBe(notices.get('pve3')!);
    expect(screen.queryByTestId('zfs-node-notice-pve2')).toBeNull();
    expect(screen.getByText('pve3')).toBeDefined();
  });

  it('opens a pool on a node with a notice to show its vdev and disks', async () => {
    const rows = [
      poolRow('pve1', 'tank'),
      poolRow('pve1', 'tank', 'tank/mirror-0', 'vdev', 2),
      poolRow('pve1', 'tank', 'tank/mirror-0/sda', 'disk', 4),
      poolRow('pve1', 'tank', 'tank/mirror-0/sdb', 'disk', 4),
      poolRow('pve1', 'tank', 'tank/mirror-1', 'vdev', 2),
      poolRow('pve1', 'tank', 'tank/mirror-1/sdc', 'disk', 4),
      poolRow('pve1', 'tank', 'tank/mirror-1/sdd', 'disk', 4),
    ];
    render(
      <ZFSPoolsTable
        latestByEntity={new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))}
        hasData
        isConnected
        error={null}
        isStale={false}
        nodeNotices={new Map([['pve1', 'pve1 notice']])}
      />,
    );
    const user = setupUser();
    expect(screen.getByTestId('zfs-node-notice-pve1').textContent).toBe('pve1 notice');
    await user.click(screen.getByText('tank'));
    await user.click(await screen.findByText('mirror-0'));
    expect(await screen.findByText('sda')).toBeDefined();
  });

  it('shows a dash for a host\'s rates while one of its pools has a blank sample, never 0', () => {
    const blank = { ...poolRow('pve1', 'backup'), read_ops_per_sec: null, write_ops_per_sec: null, read_bytes_per_sec: null, write_bytes_per_sec: null };
    const rows = [poolRow('pve1', 'tank'), blank, poolRow('pve2', 'tank')];
    render(
      <ZFSPoolsTable
        latestByEntity={new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))}
        hasData
        isConnected
        error={null}
        isStale={false}
      />,
    );

    const hostRow = (name: string) => screen.getByText(name).closest('[role="button"]')!;
    expect(hostRow('pve1').textContent).not.toContain('ops/s');
    expect(hostRow('pve1').textContent.match(/—/g)).toHaveLength(5);
    expect(hostRow('pve2').textContent).toContain('ops/s');
  });

  it('mutes the rows of a node showing its last data, and leaves a live node as it is', () => {
    const rows = [poolRow('pve1', 'tank'), poolRow('pve2', 'rpool')];
    render(
      <ZFSPoolsTable
        latestByEntity={new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))}
        hasData
        isConnected
        error={null}
        isStale={false}
        nodeNotices={new Map([['pve1', "Can't reach pve1 over SSH on port 22. Showing the last data, from 00:32."]])}
        oldHosts={new Set(['pve1'])}
      />,
    );

    const oldRows = document.querySelectorAll('[data-old="true"]');
    expect([...oldRows].map((el) => el.textContent.includes('pve1') || el.getAttribute('data-testid'))).toEqual([true, 'zfs-pools-pve1']);
    expect(oldRows[0].className).toContain('*:opacity-60');
    expect(oldRows[1].className).toBe('opacity-60');
    expect(screen.getByTestId('zfs-pools-pve1').textContent).toContain('tank');
    expect(screen.getByTestId('zfs-pools-pve1').textContent).toContain('ops/s');
    expect(screen.getByText('pve2').closest('[data-old]')).toBeNull();
  });

  it('shows the stream error before any data, and only a spinner while the connection is down', () => {
    const { unmount } = render(
      <ZFSPoolsTable latestByEntity={new Map()} hasData={false} isConnected error={new Error('stream failed')} isStale={false} />,
    );
    expect(screen.getByText('Error connecting to ZFS stats: stream failed')).toBeDefined();
    unmount();
    const { container } = render(
      <ZFSPoolsTable latestByEntity={new Map()} hasData={false} isConnected={false} error={new Error('stream failed')} isStale={false} />,
    );
    expect(screen.queryByText(/stream failed/)).toBeNull();
    expect(container.querySelector('[role="status"], svg')).not.toBeNull();
  });
});
