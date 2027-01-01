import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import ZFSPoolAlerts from '../ZFSPoolAlerts';
import { poolProblemMessage, zfsDeviceState } from '@/lib/zfs/device-state';
import type { ZFSStatsRow } from '@/types/zfs';

function row(host: string, entity: string, state: string | null, overrides: Partial<ZFSStatsRow> = {}): ZFSStatsRow {
  return {
    time: 1000,
    host,
    pool: entity.split('/')[0],
    entity,
    entity_type: 'pool',
    indent: 0,
    capacity_alloc: null,
    capacity_free: null,
    read_ops_per_sec: null,
    write_ops_per_sec: null,
    read_bytes_per_sec: null,
    write_bytes_per_sec: null,
    utilization_percent: null,
    state,
    ...overrides,
  };
}

function shownFor(...rows: ZFSStatsRow[]): (string | null)[] {
  render(<ZFSPoolAlerts latestByEntity={new Map(rows.map((r) => [`${r.host}/${r.entity}`, r]))} />);
  return screen.queryAllByRole('alert').map((alert) => alert.textContent);
}

const banner = (pool: string, host: string, state: string) => poolProblemMessage(pool, host, zfsDeviceState(state)!);

describe('ZFSPoolAlerts', () => {
  it('shows one banner for each pool with a problem, the worst first', () => {
    expect(shownFor(row('pve1', 'tank', 'DEGRADED'), row('pve1', 'rpool', 'ONLINE'), row('pve2', 'tank', 'UNAVAIL'))).toEqual([
      banner('tank', 'pve2', 'UNAVAIL'),
      banner('tank', 'pve1', 'DEGRADED'),
    ]);
  });

  it('shows none for a failed disk or spare whose pool is online, or for a pool without a state', () => {
    expect(shownFor(
      row('pve1', 'tank', 'ONLINE'),
      row('pve1', 'tank/@spares/sdd', 'FAULTED', { entity_type: 'disk' }),
      row('pve1', 'backup', null),
    )).toEqual([]);
  });

  it('forgets a degraded pool that is gone from the newest sample of its host', () => {
    expect(shownFor(row('pve1', 'tank', 'DEGRADED'), row('pve1', 'rpool', 'ONLINE', { time: 2000 }))).toEqual([]);
  });
});
