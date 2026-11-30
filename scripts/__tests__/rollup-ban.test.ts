import { describe, expect, test } from 'bun:test';

import {
  addedAfterBase,
  governedRollups,
  migrationNumber,
  refreshingSuccessors,
  ROLLUP_RULE_STARTS_AT,
  rollupProblems,
  unreadableBuckets,
} from '../migration-verify/rollup-ban';
import type { AggregateCatalogRow, PolicyJob, RollupState, TierColumns } from '../migration-verify/rollup-ban';

const MINUTE = 60;
const HOUR = 3600;

const CATALOG: AggregateCatalogRow[] = [
  { view: 'public.docker_stats_1h', materialization: '_ti._mat_10', source: '_ti._mat_9', bucketSeconds: HOUR },
  { view: 'public.docker_stats_1m', materialization: '_ti._mat_9', source: 'public.docker_stats', bucketSeconds: MINUTE },
  { view: 'public.docker_stats_1m_v2', materialization: '_ti._mat_30', source: 'public.docker_stats', bucketSeconds: 5 * MINUTE },
  { view: 'public.gpu_stats_1m', materialization: '_ti._mat_31', source: 'public.gpu_stats', bucketSeconds: MINUTE },
  { view: 'public.gpu_stats_1h', materialization: '_ti._mat_32', source: '_ti._mat_31', bucketSeconds: HOUR },
  { view: 'public.gpu_stats_1d', materialization: '_ti._mat_33', source: '_ti._mat_32', bucketSeconds: 24 * HOUR },
];

const GOVERNED = governedRollups(CATALOG);

function state(materialization: string, root: string, rows: number): RollupState {
  return { materialization, root, rows };
}

function policies(...views: string[]): PolicyJob[] {
  return views.map(target => ({ proc: 'policy_refresh_continuous_aggregate', target, scheduled: true }));
}

const ALL_REFRESHED = policies(...GOVERNED.map(rollup => rollup.view));

describe('migrationNumber', () => {
  test('reads the three-digit prefix the rule starts from', () => {
    expect(migrationNumber('055_proxmox_connections.sql')).toBeLessThan(ROLLUP_RULE_STARTS_AT);
    expect(migrationNumber('056_case.sql')).toBe(ROLLUP_RULE_STARTS_AT);
  });
});

describe('governedRollups', () => {
  test('traces every aggregate, versioned and new-source ones included, down to its stats hypertable', () => {
    expect(GOVERNED.map(rollup => [rollup.view, rollup.root, rollup.depth])).toEqual([
      ['public.docker_stats_1m', 'public.docker_stats', 0],
      ['public.docker_stats_1m_v2', 'public.docker_stats', 0],
      ['public.gpu_stats_1m', 'public.gpu_stats', 0],
      ['public.docker_stats_1h', 'public.docker_stats', 1],
      ['public.gpu_stats_1h', 'public.gpu_stats', 1],
      ['public.gpu_stats_1d', 'public.gpu_stats', 2],
    ]);
  });

  test('reads an aggregate as hourly from its bucket width, not its name', () => {
    expect(GOVERNED.filter(rollup => rollup.hourly).map(rollup => rollup.view)).toEqual([
      'public.docker_stats_1h',
      'public.gpu_stats_1h',
      'public.gpu_stats_1d',
    ]);
  });

  test('stops on a catalog that reads as a cycle', () => {
    const looped = governedRollups([
      { view: 'a', materialization: 'ma', source: 'mb', bucketSeconds: HOUR },
      { view: 'b', materialization: 'mb', source: 'ma', bucketSeconds: HOUR },
    ]);
    expect(looped.map(rollup => [rollup.view, rollup.depth])).toEqual([
      ['a', 2],
      ['b', 2],
    ]);
  });

  test('reads an aggregate with no bucket width as not hourly and names it', () => {
    const rows: AggregateCatalogRow[] = [{ view: 'public.x_1m', materialization: 'm', source: 'public.x', bucketSeconds: null }];
    expect(governedRollups(rows).map(rollup => rollup.hourly)).toEqual([false]);
    expect(unreadableBuckets(rows)).toEqual(['public.x_1m has no bucket width in the catalog']);
    expect(unreadableBuckets(CATALOG)).toEqual([]);
  });
});

describe('addedAfterBase', () => {
  const base: TierColumns = new Map([['public.docker_stats_1m', new Set(['time', 'cpu_percent'])]]);

  test('is true only for a column missing from a view the base already had', () => {
    expect(addedAfterBase(base, 'public.docker_stats_1m', 'pids_current')).toBe(true);
    expect(addedAfterBase(base, 'public.docker_stats_1m', 'cpu_percent')).toBe(false);
    expect(addedAfterBase(base, 'public.docker_stats_1m_v2', 'cpu_percent')).toBe(false);
    expect(addedAfterBase(undefined, 'public.docker_stats_1m', 'pids_current')).toBe(false);
  });
});

describe('refreshingSuccessors', () => {
  test('finds rollups of the same width over the same stats table that refresh on a schedule', () => {
    const refreshed = policies('public.docker_stats_1m_v2', 'public.docker_stats_1h', 'public.gpu_stats_1m');
    expect(refreshingSuccessors(GOVERNED, refreshed, 'public.docker_stats_1m').map(rollup => rollup.view)).toEqual(['public.docker_stats_1m_v2']);
    expect(refreshingSuccessors(GOVERNED, refreshed, 'public.docker_stats_1h')).toEqual([]);
    expect(refreshingSuccessors(GOVERNED, policies('public.gpu_stats_1m'), 'public.docker_stats_1m')).toEqual([]);
    expect(refreshingSuccessors(GOVERNED, refreshed, 'public.missing')).toEqual([]);
  });

  test('ignores a successor whose refresh is unscheduled', () => {
    const jobs: PolicyJob[] = [{ proc: 'policy_refresh_continuous_aggregate', target: 'public.docker_stats_1m_v2', scheduled: false }];
    expect(refreshingSuccessors(GOVERNED, jobs, 'public.docker_stats_1m')).toEqual([]);
  });
});

describe('rollupProblems', () => {
  const before = new Map([
    ['public.docker_stats_1m', state('_ti._mat_9', 'public.docker_stats', 1655)],
    ['public.docker_stats_1h', state('_ti._mat_10', 'public.docker_stats', 49)],
  ]);

  test('passes when every rollup keeps its materialization, its rows and a scheduled refresh', () => {
    const after = new Map([
      ['public.docker_stats_1m', state('_ti._mat_9', 'public.docker_stats', 1655)],
      ['public.docker_stats_1h', state('_ti._mat_10', 'public.docker_stats', 50)],
    ]);
    expect(rollupProblems(before, after, GOVERNED, ALL_REFRESHED)).toEqual([]);
  });

  test('names a rollup that is gone, recreated or holds fewer rows, with the counts', () => {
    const dropped = new Map([['public.docker_stats_1h', state('_ti._mat_10', 'public.docker_stats', 49)]]);
    expect(rollupProblems(before, dropped, GOVERNED, ALL_REFRESHED)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) no longer exists',
    ]);

    const recreated = new Map([
      ['public.docker_stats_1m', state('_ti._mat_40', 'public.docker_stats', 1655)],
      ['public.docker_stats_1h', state('_ti._mat_10', 'public.docker_stats', 0)],
    ]);
    expect(rollupProblems(before, recreated, GOVERNED, ALL_REFRESHED)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) was dropped and recreated (_ti._mat_9 became _ti._mat_40)',
      'public.docker_stats_1h (rolls up public.docker_stats) held 49 rows before and 0 after',
    ]);
  });

  test('fails a retention policy on any hourly or coarser rollup, scheduled or not, and allows one on a minute tier', () => {
    const jobs: PolicyJob[] = [
      ...ALL_REFRESHED,
      { proc: 'policy_retention', target: 'public.docker_stats_1m', scheduled: true },
      { proc: 'policy_retention', target: 'public.docker_stats_1h', scheduled: false },
      { proc: 'policy_retention', target: 'public.gpu_stats_1d', scheduled: true },
    ];
    expect(rollupProblems(new Map(), new Map(), GOVERNED, jobs)).toEqual([
      'public.docker_stats_1h (rolls up public.docker_stats) has a retention policy',
      'public.gpu_stats_1d (rolls up public.gpu_stats) has a retention policy',
    ]);
  });

  test('fails a new rollup without a scheduled refresh policy', () => {
    const jobs: PolicyJob[] = [
      ...policies(...GOVERNED.map(rollup => rollup.view).filter(view => view !== 'public.gpu_stats_1h' && view !== 'public.docker_stats_1m_v2')),
      { proc: 'policy_refresh_continuous_aggregate', target: 'public.gpu_stats_1h', scheduled: false },
    ];
    expect(rollupProblems(new Map(), new Map(), GOVERNED, jobs)).toEqual([
      'public.docker_stats_1m_v2 (rolls up public.docker_stats) has no scheduled refresh policy',
      'public.gpu_stats_1h (rolls up public.gpu_stats) has no scheduled refresh policy',
    ]);
  });

  describe('freezing an existing rollup', () => {
    const existing = new Map([
      ['public.docker_stats_1m', state('_ti._mat_9', 'public.docker_stats', 1655)],
      ['public.docker_stats_1h', state('_ti._mat_10', 'public.docker_stats', 49)],
      ['public.gpu_stats_1m', state('_ti._mat_31', 'public.gpu_stats', 10)],
      ['public.gpu_stats_1h', state('_ti._mat_32', 'public.gpu_stats', 1)],
      ['public.gpu_stats_1d', state('_ti._mat_33', 'public.gpu_stats', 1)],
    ]);
    const frozen = (...successors: PolicyJob[]): PolicyJob[] => [
      ...policies('public.docker_stats_1h', 'public.gpu_stats_1m', 'public.gpu_stats_1h', 'public.gpu_stats_1d'),
      { proc: 'policy_refresh_continuous_aggregate', target: 'public.docker_stats_1m', scheduled: false },
      ...successors,
    ];

    test('passes when the same migration adds a scheduled successor over the same source', () => {
      expect(rollupProblems(existing, existing, GOVERNED, frozen(...policies('public.docker_stats_1m_v2')))).toEqual([]);
    });

    test('fails with no successor, or one over another source', () => {
      const withoutSuccessor = governedRollups(CATALOG.filter(row => row.view !== 'public.docker_stats_1m_v2'));
      expect(rollupProblems(existing, existing, withoutSuccessor, frozen())).toEqual([
        'public.docker_stats_1m (rolls up public.docker_stats) stopped its refresh policy without adding a successor over public.docker_stats',
      ]);

      const otherSource = governedRollups([
        ...CATALOG.filter(row => row.view !== 'public.docker_stats_1m_v2'),
        { view: 'public.zfs_stats_1m_v2', materialization: '_ti._mat_40', source: 'public.zfs_stats', bucketSeconds: MINUTE },
      ]);
      expect(rollupProblems(existing, existing, otherSource, frozen(...policies('public.zfs_stats_1m_v2')))).toEqual([
        'public.docker_stats_1m (rolls up public.docker_stats) stopped its refresh policy without adding a successor over public.docker_stats',
      ]);
    });

    test('fails when the successor does not refresh either', () => {
      const unscheduled: PolicyJob = { proc: 'policy_refresh_continuous_aggregate', target: 'public.docker_stats_1m_v2', scheduled: false };
      expect(rollupProblems(existing, existing, GOVERNED, frozen(unscheduled))).toEqual([
        'public.docker_stats_1m (rolls up public.docker_stats) stopped its refresh policy without adding a successor over public.docker_stats',
        'public.docker_stats_1m_v2 (rolls up public.docker_stats) has no scheduled refresh policy',
      ]);
    });
  });
});
