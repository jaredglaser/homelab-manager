import { describe, expect, it } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { useZfsPoolNotices } from '../useZfsPoolNotices';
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

const byEntity = (...rows: ZFSStatsRow[]) => new Map(rows.map((r) => [`${r.host}/${r.entity}`, r]));
const noticesFor = (...rows: ZFSStatsRow[]) => renderHook(() => useZfsPoolNotices(byEntity(...rows), false)).result.current;
const title = (pool: string, host: string, state: string) => poolProblemMessage(pool, host, zfsDeviceState(state)!)!;

describe('useZfsPoolNotices', () => {
  it('has one notice for each pool with a problem, the worst first', () => {
    expect(noticesFor(
      row('pve1', 'tank', 'DEGRADED'),
      row('pve1', 'rpool', 'ONLINE'),
      row('pve1', 'backup', 'UNAVAIL'),
      row('pve2', 'tank', 'SUSPENDED'),
    )).toEqual([
      { problem: 'pve2/tank', severity: 'error', title: title('tank', 'pve2', 'SUSPENDED'), shortTitle: 'Suspended' },
      { problem: 'pve1/backup', severity: 'error', title: title('backup', 'pve1', 'UNAVAIL'), shortTitle: 'Unavailable' },
      { problem: 'pve1/tank', severity: 'warning', title: title('tank', 'pve1', 'DEGRADED'), shortTitle: 'Degraded' },
    ]);
  });

  it('has none for a failed disk or spare whose pool is online, or for a pool without a state', () => {
    expect(noticesFor(
      row('pve1', 'tank', 'ONLINE'),
      row('pve1', 'tank/@spares/sdd', 'FAULTED', { entity_type: 'disk' }),
      row('pve1', 'backup', null),
    )).toEqual([]);
  });

  it('forgets a degraded pool that is gone from the newest sample of its host', () => {
    expect(noticesFor(row('pve1', 'tank', 'DEGRADED'), row('pve1', 'rpool', 'ONLINE', { time: 2000 }))).toEqual([]);
  });

  it('can\'t tell before the page has loaded or without any pool, and stays once it has loaded', () => {
    const rows = byEntity(row('pve1', 'tank', 'DEGRADED'));
    const { result, rerender } = renderHook(({ shown, isLoading }) => useZfsPoolNotices(shown, isLoading), { initialProps: { shown: rows, isLoading: true } });
    expect(result.current).toBeUndefined();
    rerender({ shown: rows, isLoading: false });
    expect(result.current).toHaveLength(1);
    rerender({ shown: rows, isLoading: true });
    expect(result.current).toHaveLength(1);
    rerender({ shown: new Map(), isLoading: false });
    expect(result.current).toBeUndefined();
  });
});
