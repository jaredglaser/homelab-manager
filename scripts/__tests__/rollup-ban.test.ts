import { describe, expect, test } from 'bun:test';

import {
  addedAfterBase,
  governedRollups,
  migrationNumber,
  ROLLUP_RULE_STARTS_AT,
  rollupProblems,
  unreadableBuckets,
} from '../migration-verify/rollup-ban';
import type { AggregateCatalogRow, BaseColumns, PolicyJob, RollupState } from '../migration-verify/rollup-ban';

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

function state(view: string, root: string, rows: number): RollupState {
  return { view, root, rows };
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
  const base: BaseColumns = new Map([['docker_stats', new Set(['time', 'cpu_percent'])]]);

  test('is true only for a column missing from a table the base already had', () => {
    expect(addedAfterBase(base, 'docker_stats', 'pids_current')).toBe(true);
    expect(addedAfterBase(base, 'docker_stats', 'cpu_percent')).toBe(false);
    expect(addedAfterBase(base, 'gpu_stats', 'cpu_percent')).toBe(false);
    expect(addedAfterBase(undefined, 'docker_stats', 'pids_current')).toBe(false);
  });
});

describe('rollupProblems', () => {
  const docker = governedRollups(CATALOG.filter(row => row.view.startsWith('public.docker_stats_1') && row.view !== 'public.docker_stats_1m_v2'));
  const before = new Map([
    ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
    ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 49)],
  ]);
  const dockerRefreshed = policies('public.docker_stats_1m', 'public.docker_stats_1h');

  test('passes when every rollup keeps its materialization, its rows and a scheduled refresh', () => {
    const after = new Map([
      ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 50)],
    ]);
    expect(rollupProblems(before, after, docker, dockerRefreshed)).toEqual([]);
  });

  test('keeps a rollup the migration renamed, since its materialization and rows are unchanged', () => {
    const renamed = governedRollups([
      { view: 'public.docker_stats_1m_v1', materialization: '_ti._mat_9', source: 'public.docker_stats', bucketSeconds: MINUTE },
      { view: 'public.docker_stats_1h', materialization: '_ti._mat_10', source: '_ti._mat_9', bucketSeconds: HOUR },
    ]);
    const after = new Map([
      ['_ti._mat_9', state('public.docker_stats_1m_v1', 'public.docker_stats', 1655)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 49)],
    ]);
    expect(rollupProblems(before, after, renamed, policies('public.docker_stats_1m_v1', 'public.docker_stats_1h'))).toEqual([]);
  });

  test('names a rollup that is gone, recreated or holds fewer rows, with the counts', () => {
    const hourlyOnly = governedRollups(CATALOG.filter(row => row.view === 'public.docker_stats_1h'));
    const dropped = new Map([['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 49)]]);
    expect(rollupProblems(before, dropped, hourlyOnly, dockerRefreshed)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) no longer exists',
    ]);

    const rebuilt = governedRollups([
      { view: 'public.docker_stats_1m', materialization: '_ti._mat_40', source: 'public.docker_stats', bucketSeconds: MINUTE },
      { view: 'public.docker_stats_1h', materialization: '_ti._mat_10', source: '_ti._mat_40', bucketSeconds: HOUR },
    ]);
    const recreated = new Map([
      ['_ti._mat_40', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
    ]);
    expect(rollupProblems(before, recreated, rebuilt, dockerRefreshed)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) was dropped and recreated (_ti._mat_9 became _ti._mat_40)',
      'public.docker_stats_1h (rolls up public.docker_stats) held 49 rows before and 0 after',
    ]);
  });

  test('lets a migration drop or rebuild a rollup that held no rows', () => {
    const empty = new Map([
      ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
    ]);
    const rebuilt = governedRollups([
      { view: 'public.docker_stats_1m', materialization: '_ti._mat_40', source: 'public.docker_stats', bucketSeconds: 5 * MINUTE },
      { view: 'public.docker_stats_1h', materialization: '_ti._mat_41', source: '_ti._mat_40', bucketSeconds: HOUR },
    ]);
    expect(rollupProblems(empty, new Map(), rebuilt, dockerRefreshed)).toEqual([]);
  });

  test('fails a version added beside a rollup that held no rows, and allows one beside a rollup with history', () => {
    const versioned = governedRollups(CATALOG.filter(row => row.view.startsWith('public.docker_stats_1')));
    const jobs = policies('public.docker_stats_1m', 'public.docker_stats_1m_v2', 'public.docker_stats_1h');
    const empty = new Map([
      ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
    ]);
    expect(rollupProblems(empty, empty, versioned, jobs)).toEqual([
      'public.docker_stats_1m_v2 was added beside public.docker_stats_1m, which holds no rows: rebuild public.docker_stats_1m in place instead',
    ]);
    expect(rollupProblems(before, before, versioned, jobs)).toEqual([]);
  });

  test('allows a new rollup over another source, or at another depth, beside an empty one', () => {
    const empty = new Map([['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)]]);
    const added = governedRollups(CATALOG.filter(row => !row.view.endsWith('_v2')));
    expect(rollupProblems(empty, empty, added, ALL_REFRESHED.filter(job => job.target !== 'public.docker_stats_1m_v2'))).toEqual([]);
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

  test('fails any rollup, old or new, without a scheduled refresh policy', () => {
    const jobs: PolicyJob[] = [
      ...policies('public.docker_stats_1h', 'public.gpu_stats_1m', 'public.gpu_stats_1d'),
      { proc: 'policy_refresh_continuous_aggregate', target: 'public.docker_stats_1m', scheduled: false },
      { proc: 'policy_refresh_continuous_aggregate', target: 'public.docker_stats_1m_v2', scheduled: true },
      { proc: 'policy_retention', target: 'public.gpu_stats_1h', scheduled: true },
    ];
    expect(rollupProblems(before, before, GOVERNED, jobs)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) has no scheduled refresh policy',
      'public.gpu_stats_1h (rolls up public.gpu_stats) has a retention policy',
      'public.gpu_stats_1h (rolls up public.gpu_stats) has no scheduled refresh policy',
    ]);
  });
});
