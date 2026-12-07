import { describe, expect, test } from 'bun:test';

import {
  addedAfterBase,
  droppedViews,
  governedRollups,
  migrationNumber,
  describeRestoreMode,
  restoreModeRefusal,
  restoreModeResetCommand,
  restoreModeTurnedOn,
  ROLLUP_RULE_STARTS_AT,
  rollupProblems,
  unreadableCatalogRows,
} from '../migration-verify/rollup-ban';
import type { AggregateCatalogRow, BaseColumns, DatabaseSetting, PolicyJob, RollupSnapshot, RollupState } from '../migration-verify/rollup-ban';

const MINUTE = 60;
const HOUR = 3600;

function aggregate(view: string, materialization: string, source: string, bucketSeconds: number | null): AggregateCatalogRow {
  return { view, materialization, source, sourceTimeColumn: 'time', sourceTimeType: 'timestamp with time zone', bucketSeconds };
}

const CATALOG: AggregateCatalogRow[] = [
  aggregate('public.docker_stats_1h', '_ti._mat_10', '_ti._mat_9', HOUR),
  aggregate('public.docker_stats_1m', '_ti._mat_9', 'public.docker_stats', MINUTE),
  aggregate('public.docker_stats_15m', '_ti._mat_30', 'public.docker_stats', 15 * MINUTE),
  aggregate('public.gpu_stats_1m', '_ti._mat_31', 'public.gpu_stats', MINUTE),
  aggregate('public.gpu_stats_1h', '_ti._mat_32', '_ti._mat_31', HOUR),
  aggregate('public.gpu_stats_1d', '_ti._mat_33', '_ti._mat_32', 24 * HOUR),
];

const GOVERNED = governedRollups(CATALOG);

function state(view: string, root: string, rows: number): RollupState {
  return { view, root, rows };
}

const MINUTE_REFRESH = {
  schedule_interval: '00:01:00',
  fixed_schedule: 'true',
  max_runtime: '00:00:00',
  max_retries: '-1',
  retry_period: '00:01:00',
  'config.start_offset': '"06:00:00"',
  'config.end_offset': '"00:01:00"',
};

function refresh(hypertable: string, change: Partial<PolicyJob> = {}, settings: Record<string, string> = {}): PolicyJob {
  return {
    proc: 'policy_refresh_continuous_aggregate',
    hypertable,
    scheduled: true,
    paused: false,
    settings: { ...MINUTE_REFRESH, ...settings },
    ...change,
  };
}

function retention(hypertable: string): PolicyJob {
  return { ...refresh(hypertable), proc: 'policy_retention', settings: { schedule_interval: '1 day', 'config.drop_after': '"30 days"' } };
}

function snapshot(states: Array<[string, RollupState]>, jobs: PolicyJob[]): RollupSnapshot {
  return { states: new Map(states), jobs };
}

const ALL_REFRESHED = GOVERNED.map(rollup => refresh(rollup.materialization));

describe('migrationNumber', () => {
  test('reads the three-digit prefix the rule starts from', () => {
    expect(migrationNumber('055_proxmox_connections.sql')).toBeLessThan(ROLLUP_RULE_STARTS_AT);
    expect(migrationNumber('056_case.sql')).toBe(ROLLUP_RULE_STARTS_AT);
  });
});

describe('governedRollups', () => {
  test('traces every aggregate, versioned and new-source ones included, down to its stats hypertable', () => {
    expect(GOVERNED.map(rollup => [rollup.view, rollup.root, rollup.depth])).toEqual([
      ['public.docker_stats_15m', 'public.docker_stats', 0],
      ['public.docker_stats_1m', 'public.docker_stats', 0],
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
    const looped = governedRollups([aggregate('a', 'ma', 'mb', HOUR), aggregate('b', 'mb', 'ma', HOUR)]);
    expect(looped.map(rollup => [rollup.view, rollup.depth])).toEqual([
      ['a', 2],
      ['b', 2],
    ]);
  });

  test('reads an aggregate with no bucket width as not hourly and names it', () => {
    const rows = [aggregate('public.x_1m', 'm', 'public.x', null)];
    expect(governedRollups(rows).map(rollup => rollup.hourly)).toEqual([false]);
    expect(unreadableCatalogRows(rows)).toEqual(['public.x_1m has no bucket width in the catalog']);
    expect(unreadableCatalogRows(CATALOG)).toEqual([]);
  });

  test('names an aggregate on an integer time column and leaves it unrefreshed', () => {
    const rows = [{ ...aggregate('public.int_metrics_60', 'm', 'public.int_metrics', MINUTE), sourceTimeType: 'bigint' }];
    expect(unreadableCatalogRows(rows)).toEqual([
      'public.int_metrics_60 reads public.int_metrics, whose time column is bigint, which the harness cannot refresh',
    ]);
    expect(governedRollups(rows).map(rollup => rollup.readable)).toEqual([false]);
    expect(GOVERNED.every(rollup => rollup.readable)).toBe(true);
  });

  test('names an aggregate on a timestamp or date column, since a timestamptz refresh window is refused for both', () => {
    const rows = ['timestamp without time zone', 'date'].map(type => ({ ...aggregate(`public.${type}_1m`, type, 'public.m', MINUTE), sourceTimeType: type }));
    expect(unreadableCatalogRows(rows)).toEqual([
      'public.timestamp without time zone_1m reads public.m, whose time column is timestamp without time zone, which the harness cannot refresh',
      'public.date_1m reads public.m, whose time column is date, which the harness cannot refresh',
    ]);
    expect(governedRollups(rows).map(rollup => rollup.readable)).toEqual([false, false]);
  });

  test('names an aggregate whose source has no time column in the catalog', () => {
    const rows = [{ ...aggregate('public.x_1m', 'm', 'public.x', MINUTE), sourceTimeColumn: null }];
    expect(unreadableCatalogRows(rows)).toEqual(['public.x_1m reads public.x, which has no time dimension in the catalog']);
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
  const docker = governedRollups(CATALOG.filter(row => ['public.docker_stats_1m', 'public.docker_stats_1h'].includes(row.view)));
  const hourlyRefresh = refresh('_ti._mat_10', {}, { schedule_interval: '01:00:00', 'config.start_offset': '"3 days"', 'config.end_offset': '"01:00:00"' });
  const dockerRefreshed = [refresh('_ti._mat_9'), hourlyRefresh];
  const held: Array<[string, RollupState]> = [
    ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
    ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 49)],
  ];
  const before = snapshot(held, dockerRefreshed);

  test('passes when every rollup keeps its materialization, its rows and its refresh schedule', () => {
    const after = snapshot(
      [
        ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
        ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 50)],
      ],
      dockerRefreshed
    );
    expect(rollupProblems(before, after, docker)).toEqual([]);
  });

  test('keeps a rollup the migration renamed, since its materialization, rows and refresh job are unchanged', () => {
    const renamed = governedRollups([
      aggregate('public.docker_stats_1m_v1', '_ti._mat_9', 'public.docker_stats', MINUTE),
      aggregate('public.docker_stats_1h', '_ti._mat_10', '_ti._mat_9', HOUR),
    ]);
    const after = snapshot(
      [
        ['_ti._mat_9', state('public.docker_stats_1m_v1', 'public.docker_stats', 1655)],
        ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 49)],
      ],
      dockerRefreshed
    );
    expect(rollupProblems(before, after, renamed)).toEqual([]);
  });

  test('names a rollup that is gone, recreated or holds fewer rows, with the counts', () => {
    const hourlyOnly = governedRollups(CATALOG.filter(row => row.view === 'public.docker_stats_1h'));
    const dropped = snapshot([held[1]], dockerRefreshed);
    expect(rollupProblems(before, dropped, hourlyOnly)).toEqual(['public.docker_stats_1m (rolls up public.docker_stats) no longer exists']);

    const rebuilt = governedRollups([
      aggregate('public.docker_stats_1m', '_ti._mat_40', 'public.docker_stats', MINUTE),
      aggregate('public.docker_stats_1h', '_ti._mat_10', '_ti._mat_40', HOUR),
    ]);
    const recreated = snapshot(
      [
        ['_ti._mat_40', state('public.docker_stats_1m', 'public.docker_stats', 1655)],
        ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
      ],
      [refresh('_ti._mat_40'), hourlyRefresh]
    );
    expect(rollupProblems(before, recreated, rebuilt)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) was dropped and recreated (_ti._mat_9 became _ti._mat_40)',
      'public.docker_stats_1h (rolls up public.docker_stats) held 49 rows before and 0 after',
    ]);
  });

  test('lets a migration drop or rebuild a rollup that held no rows', () => {
    const empty = snapshot(
      [
        ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)],
        ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
      ],
      dockerRefreshed
    );
    const rebuilt = governedRollups([
      aggregate('public.docker_stats_1m', '_ti._mat_40', 'public.docker_stats', 5 * MINUTE),
      aggregate('public.docker_stats_1h', '_ti._mat_41', '_ti._mat_40', HOUR),
    ]);
    expect(rollupProblems(empty, snapshot([], [refresh('_ti._mat_40'), refresh('_ti._mat_41')]), rebuilt)).toEqual([]);
  });

  test('passes a version or a new tier added beside an existing rollup, whether that rollup holds rows or not', () => {
    const withVersion = governedRollups([
      ...CATALOG.filter(row => row.view.startsWith('public.docker_stats_1')),
      aggregate('public.docker_stats_1h_v2', '_ti._mat_34', '_ti._mat_9', HOUR),
    ]);
    const jobs = withVersion.map(rollup => refresh(rollup.materialization));
    const empty: Array<[string, RollupState]> = [
      ['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)],
      ['_ti._mat_10', state('public.docker_stats_1h', 'public.docker_stats', 0)],
    ];
    expect(rollupProblems(snapshot(empty, jobs), snapshot(empty, jobs), withVersion)).toEqual([]);
    expect(rollupProblems(snapshot(held, jobs), snapshot(held, jobs), withVersion)).toEqual([]);
  });

  test('fails a retention policy on any hourly or coarser rollup, scheduled or not, and allows one on a minute tier', () => {
    const jobs = [...ALL_REFRESHED, retention('_ti._mat_9'), { ...retention('_ti._mat_10'), scheduled: false }, retention('_ti._mat_33')];
    expect(rollupProblems(snapshot([], []), snapshot([], jobs), GOVERNED)).toEqual([
      'public.docker_stats_1h (rolls up public.docker_stats) has a retention policy',
      'public.gpu_stats_1d (rolls up public.gpu_stats) has a retention policy',
    ]);
  });

  test('fails any rollup, old or new, whose refresh policy is missing, unscheduled or paused', () => {
    const jobs = [
      refresh('_ti._mat_9', { scheduled: false }),
      refresh('_ti._mat_10', { paused: true }),
      refresh('_ti._mat_30'),
      refresh('_ti._mat_31'),
      retention('_ti._mat_32'),
      refresh('_ti._mat_33'),
    ];
    expect(rollupProblems(snapshot([], []), snapshot([], jobs), GOVERNED)).toEqual([
      'public.docker_stats_1m (rolls up public.docker_stats) has an unscheduled refresh policy',
      'public.docker_stats_1h (rolls up public.docker_stats) has its refresh policy paused or its next run put off',
      'public.gpu_stats_1h (rolls up public.gpu_stats) has a retention policy',
      'public.gpu_stats_1h (rolls up public.gpu_stats) has no refresh policy',
    ]);
  });

  test('fails a change to any refresh setting of a rollup that existed before, even an empty one, naming the setting', () => {
    const emptyBefore = snapshot([['_ti._mat_9', state('public.docker_stats_1m', 'public.docker_stats', 0)], held[1]], dockerRefreshed);
    const changes: Array<[Record<string, string>, string]> = [
      [{ schedule_interval: '100 years' }, 'schedule_interval was 00:01:00, now 100 years'],
      [{ fixed_schedule: 'false' }, 'fixed_schedule was true, now false'],
      [{ max_runtime: '00:00:01' }, 'max_runtime was 00:00:00, now 00:00:01'],
      [{ max_retries: '0' }, 'max_retries was -1, now 0'],
      [{ retry_period: '1 day' }, 'retry_period was 00:01:00, now 1 day'],
      [{ 'config.start_offset': '"01:00:00"' }, 'config.start_offset was "06:00:00", now "01:00:00"'],
      [{ 'config.end_offset': '"7 days"' }, 'config.end_offset was "00:01:00", now "7 days"'],
      [{ 'config.max_batches_per_execution': '1' }, 'config.max_batches_per_execution was unset, now 1'],
    ];
    for (const [settings, named] of changes) {
      expect(rollupProblems(emptyBefore, snapshot(held, [refresh('_ti._mat_9', {}, settings), hourlyRefresh]), docker)).toEqual([
        `public.docker_stats_1m (rolls up public.docker_stats) changed its refresh policy: ${named}`,
      ]);
    }
  });

  test('fails a refresh policy removed and added again with another schedule', () => {
    const readded = refresh('_ti._mat_10', {}, { ...hourlyRefresh.settings, schedule_interval: '1 day' });
    expect(rollupProblems(before, snapshot(held, [dockerRefreshed[0], readded]), docker)).toEqual([
      'public.docker_stats_1h (rolls up public.docker_stats) changed its refresh policy: schedule_interval was 01:00:00, now 1 day',
    ]);
  });

  test('lists every job in full when a rollup gains a second refresh policy', () => {
    const problems = rollupProblems(before, snapshot(held, [...dockerRefreshed, refresh('_ti._mat_9')]), docker);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith('public.docker_stats_1m (rolls up public.docker_stats) changed its refresh policy: was config.end_offset "00:01:00", ');
    expect(problems[0]).toContain(', now config.end_offset "00:01:00", ');
    expect(problems[0]).toContain(' and config.end_offset ');
  });
});

describe('restoreModeTurnedOn', () => {
  const database = (setconfig: string[]): DatabaseSetting => ({ role: null, everyDatabase: false, setconfig });
  const roleInDatabase = (role: string, setconfig: string[]): DatabaseSetting => ({ role, everyDatabase: false, setconfig });
  const roleWide = (role: string, setconfig: string[]): DatabaseSetting => ({ role, everyDatabase: true, setconfig });
  const turnedOn = (before: DatabaseSetting[], after: DatabaseSetting[]) => restoreModeTurnedOn(before, after).map(describeRestoreMode);

  test('names every database, role-in-database and role-wide setting that turns restore mode on, in any spelling', () => {
    expect(
      turnedOn(
        [],
        [
          database(['log_min_messages=fatal', 'timescaledb.restoring=on']),
          roleInDatabase('homelab', ['TimescaleDB.Restoring=TRUE']),
          roleInDatabase('reader', ['timescaledb.restoring= yes ']),
          roleWide('postgres', ['timescaledb.restoring=1']),
          roleWide('other', ['timescaledb.restoring=t']),
        ]
      )
    ).toEqual([
      'restore mode is on for the database (timescaledb.restoring=on)',
      'restore mode is on for role homelab in the database (TimescaleDB.Restoring=TRUE)',
      'restore mode is on for role reader in the database (timescaledb.restoring= yes )',
      'restore mode is on for role postgres in every database (timescaledb.restoring=1)',
      'restore mode is on for role other in every database (timescaledb.restoring=t)',
    ]);
  });

  test('passes restore mode off and unrelated settings', () => {
    const after = [
      database(['log_min_messages=fatal', 'timescaledb.restoring=off']),
      roleWide('homelab', ['timescaledb.restoring=false', 'timescaledb.restoring=0', 'timescaledb.restoring=', 'search_path=on']),
    ];
    expect(turnedOn([], after)).toEqual([]);
  });

  test('does not blame a file for a setting that was already on before it, and names one that turned on during it', () => {
    const leftover = roleWide('postgres', ['timescaledb.restoring=on']);
    expect(turnedOn([leftover], [leftover])).toEqual([]);
    expect(turnedOn([roleWide('postgres', ['timescaledb.restoring=off'])], [leftover])).toEqual([
      'restore mode is on for role postgres in every database (timescaledb.restoring=on)',
    ]);
    expect(turnedOn([leftover], [leftover, roleInDatabase('postgres', ['timescaledb.restoring=on'])])).toEqual([
      'restore mode is on for role postgres in the database (timescaledb.restoring=on)',
    ]);
  });

  const allRoles = (setconfig: string[]): DatabaseSetting => ({ role: null, everyDatabase: true, setconfig });

  test('names ALTER ROLE ALL as every role in every database, apart from a role named unknown or ALL', () => {
    expect(turnedOn([], [allRoles(['timescaledb.restoring=on'])])).toEqual([
      'restore mode is on for every role in every database (timescaledb.restoring=on)',
    ]);
    const named = [roleWide('unknown', ['timescaledb.restoring=on']), roleWide('ALL', ['timescaledb.restoring=on'])];
    expect(turnedOn(named, [...named, allRoles(['timescaledb.restoring=on'])])).toEqual([
      'restore mode is on for every role in every database (timescaledb.restoring=on)',
    ]);
    expect(turnedOn([allRoles(['timescaledb.restoring=on'])], [allRoles(['timescaledb.restoring=on']), ...named])).toHaveLength(2);
  });
});

describe('restoreModeResetCommand', () => {
  const on = (role: string | null, everyDatabase: boolean) => restoreModeTurnedOn([], [{ role, everyDatabase, setconfig: ['timescaledb.restoring=on'] }])[0];

  test('clears a role-wide setting that had no value before, quoting the role, and uses ALL for ALTER ROLE ALL', () => {
    expect(restoreModeResetCommand(on('postgres', true))).toBe('ALTER ROLE "postgres" RESET timescaledb.restoring');
    expect(restoreModeResetCommand(on('odd "name"', true))).toBe('ALTER ROLE "odd ""name""" RESET timescaledb.restoring');
    expect(restoreModeResetCommand(on(null, true))).toBe('ALTER ROLE ALL RESET timescaledb.restoring');
  });

  test('puts back the value the same scope held before the file', () => {
    const before: DatabaseSetting[] = [
      { role: 'postgres', everyDatabase: true, setconfig: ['search_path=x', 'timescaledb.restoring=off'] },
      { role: null, everyDatabase: true, setconfig: ["timescaledb.restoring=fa'lse"] },
      { role: 'postgres', everyDatabase: false, setconfig: ['timescaledb.restoring=0'] },
    ];
    expect(restoreModeResetCommand(on('postgres', true), before)).toBe(`ALTER ROLE "postgres" SET timescaledb.restoring = 'off'`);
    expect(restoreModeResetCommand(on(null, true), before)).toBe(`ALTER ROLE ALL SET timescaledb.restoring = 'fa''lse'`);
    expect(restoreModeResetCommand(on('reader', true), before)).toBe('ALTER ROLE "reader" RESET timescaledb.restoring');
  });

  test('leaves a setting scoped to the test database to the database drop', () => {
    expect(restoreModeResetCommand(on('postgres', false))).toBeNull();
    expect(restoreModeResetCommand(on(null, false))).toBeNull();
  });
});

describe('restoreModeRefusal', () => {
  const postgresRow: DatabaseSetting[] = [{ role: 'postgres', everyDatabase: true, setconfig: ['timescaledb.restoring=on'] }];

  test('names the role command and the server configuration in one message when both turn it on', () => {
    expect(restoreModeRefusal('postgres', true, postgresRow, 'on')).toBe(
      'TimescaleDB restore mode is on for role postgres before any migration ran, so no migration can be checked. ' +
        'A role-wide setting on this server outlives the test database: run ALTER ROLE "postgres" RESET timescaledb.restoring. ' +
        'The server configuration (postgresql.conf or ALTER SYSTEM) also turns it on: turn it off there and reload the configuration. ' +
        'Then run again.'
    );
  });

  test('names only the role command when the server configuration sets it off or not at all', () => {
    const roleOnly =
      'TimescaleDB restore mode is on for role postgres before any migration ran, so no migration can be checked. ' +
      'A role-wide setting on this server outlives the test database: run ALTER ROLE "postgres" RESET timescaledb.restoring. Then run again.';
    expect(restoreModeRefusal('postgres', true, postgresRow, null)).toBe(roleOnly);
    expect(restoreModeRefusal('postgres', true, postgresRow, 'off')).toBe(roleOnly);
  });

  test('points at the server configuration when no role-wide setting turns it on', () => {
    expect(restoreModeRefusal('postgres', true, [], 'on')).toBe(
      'TimescaleDB restore mode is on for role postgres before any migration ran, so no migration can be checked. ' +
        'No role-wide setting sets it, so it comes from the server configuration (postgresql.conf or ALTER SYSTEM): turn it off there and reload the configuration. ' +
        'Then run again.'
    );
  });

  test('refuses a role-wide setting on another role, quoting each role, though the harness role is not in restore mode', () => {
    const others: DatabaseSetting[] = [
      { role: 'pr720_other', everyDatabase: true, setconfig: ['timescaledb.restoring=on'] },
      { role: 'Odd "one"', everyDatabase: true, setconfig: ['timescaledb.restoring=yes'] },
      { role: 'reader', everyDatabase: true, setconfig: ['timescaledb.restoring=off'] },
      { role: 'postgres', everyDatabase: false, setconfig: ['timescaledb.restoring=on'] },
    ];
    expect(restoreModeRefusal('postgres', false, others, null)).toBe(
      'TimescaleDB restore mode is set role-wide before any migration ran, so a migration that sets the same would pass unseen. ' +
        'A role-wide setting on this server outlives the test database: run ALTER ROLE "pr720_other" RESET timescaledb.restoring; ' +
        'ALTER ROLE "Odd ""one""" RESET timescaledb.restoring. Then run again.'
    );
  });

  test('lets the run go on when nothing turns it on', () => {
    expect(restoreModeRefusal('postgres', false, [{ role: 'reader', everyDatabase: true, setconfig: ['timescaledb.restoring=off'] }], 'on')).toBeNull();
    expect(restoreModeRefusal('postgres', false, [], null)).toBeNull();
  });
});

describe('droppedViews', () => {
  const ROLLUPS = new Set(['docker_stats_1m', 'zfs_stats_1m', 'proxmox_stats_1m']);
  const found = (sql: string) => droppedViews(sql, ROLLUPS);

  test.each([
    ['unqualified', 'DROP MATERIALIZED VIEW docker_stats_1m;'],
    ['public qualified', 'DROP MATERIALIZED VIEW public.docker_stats_1m;'],
    ['quoted', 'DROP MATERIALIZED VIEW "docker_stats_1m";'],
    ['qualified and quoted', 'DROP MATERIALIZED VIEW public."docker_stats_1m";'],
    ['both parts quoted', 'DROP MATERIALIZED VIEW "public"."docker_stats_1m";'],
    ['IF EXISTS', 'DROP MATERIALIZED VIEW IF EXISTS docker_stats_1m;'],
    ['IF EXISTS and qualified', 'drop materialized view if exists public.docker_stats_1m cascade;'],
    ['lower case', 'drop materialized view docker_stats_1m;'],
    ['mixed case', 'Drop Materialized View Docker_Stats_1M;'],
    ['upper case', 'DROP MATERIALIZED VIEW PUBLIC.DOCKER_STATS_1M;'],
    ['CASCADE', 'DROP MATERIALIZED VIEW docker_stats_1m CASCADE;'],
    ['RESTRICT', 'DROP MATERIALIZED VIEW docker_stats_1m RESTRICT'],
    ['no semicolon', 'DROP MATERIALIZED VIEW docker_stats_1m'],
    ['newlines and spaces', 'DROP\n  MATERIALIZED\tVIEW\n  IF   EXISTS\n  public . docker_stats_1m\n;'],
    ['comments between tokens', 'DROP /* x */ MATERIALIZED -- y\n VIEW /* nested /* z */ */ public/**/./**/docker_stats_1m;'],
    ['inside a DO block', "DO $$ BEGIN DROP MATERIALIZED VIEW IF EXISTS public.docker_stats_1m; END $$;"],
  ])('finds the rollup dropped %s', (_label, sql) => {
    expect(found(sql)).toEqual(['docker_stats_1m']);
  });

  test('finds every rollup in a list of names, whatever the spelling of each', () => {
    expect(found('DROP MATERIALIZED VIEW other_view, public."zfs_stats_1m" , docker_stats_1m;')).toEqual(['docker_stats_1m', 'zfs_stats_1m']);
    expect(found('DROP MATERIALIZED VIEW IF EXISTS\n  proxmox_stats_1m,\n  zfs_stats_1m\n  CASCADE;')).toEqual(['proxmox_stats_1m', 'zfs_stats_1m']);
    expect(found('DROP MATERIALIZED VIEW docker_stats_1m, docker_stats_1m;')).toEqual(['docker_stats_1m']);
  });

  test('finds a rollup in each of several statements', () => {
    expect(found('DROP MATERIALIZED VIEW docker_stats_1m;\nDROP MATERIALIZED VIEW "zfs_stats_1m";')).toEqual(['docker_stats_1m', 'zfs_stats_1m']);
  });

  test.each([
    ['another schema', 'DROP MATERIALIZED VIEW staging.docker_stats_1m;'],
    ['another quoted schema', 'DROP MATERIALIZED VIEW "staging"."docker_stats_1m";'],
    ['a quoted schema in another case', 'DROP MATERIALIZED VIEW "PUBLIC".docker_stats_1m;'],
    ['a three part name', 'DROP MATERIALIZED VIEW other.public.docker_stats_1m;'],
    ['a quoted name in another case', 'DROP MATERIALIZED VIEW "DOCKER_STATS_1M";'],
    ['a view that is not a stats rollup', 'DROP MATERIALIZED VIEW gpu_stats_1m;'],
    ['the hourly tier', 'DROP MATERIALIZED VIEW docker_stats_1h;'],
    ['a longer name', 'DROP MATERIALIZED VIEW docker_stats_1m_old;'],
    ['a longer quoted name', 'DROP MATERIALIZED VIEW public."docker_stats_1m_old";'],
    ['a prefixed name', 'DROP MATERIALIZED VIEW old_docker_stats_1m;'],
    ['a name that only ends in a stats name', 'DROP MATERIALIZED VIEW public.x.docker_stats_1m;'],
    ['a table', 'DROP TABLE docker_stats_1m;'],
    ['a plain view', 'DROP VIEW docker_stats_1m;'],
    ['a creation', 'CREATE MATERIALIZED VIEW docker_stats_1m AS SELECT 1;'],
    ['a name in a line comment', '-- DROP MATERIALIZED VIEW docker_stats_1m;\nSELECT 1;'],
    ['a name in a block comment', '/* DROP MATERIALIZED VIEW docker_stats_1m; */ SELECT 1;'],
    ['a name after the list ends', 'DROP MATERIALIZED VIEW other_view CASCADE; SELECT docker_stats_1m;'],
    ['a name after CASCADE', 'DROP MATERIALIZED VIEW other_view CASCADE docker_stats_1m;'],
    ['no drop at all', 'SELECT 1;'],
  ])('does not report %s', (_label, sql) => {
    expect(found(sql)).toEqual([]);
  });

  test('keeps a -- inside a quoted run from hiding the drop after it', () => {
    expect(found("SELECT 'a--b'; DROP MATERIALIZED VIEW docker_stats_1m;")).toEqual(['docker_stats_1m']);
    expect(found('SELECT 1 AS "a--b"; DROP MATERIALIZED VIEW docker_stats_1m;')).toEqual(['docker_stats_1m']);
    expect(found("SELECT 'it''s /* open'; DROP MATERIALIZED VIEW docker_stats_1m;")).toEqual(['docker_stats_1m']);
  });

  test.each([
    ['an escaped quote in an E string', "SELECT E'\\' -- '; DROP MATERIALIZED VIEW docker_stats_1m;"],
    ['a lower case e string', "SELECT e'\\' /* '; DROP MATERIALIZED VIEW docker_stats_1m;"],
    ['an escaped backslash before the closing quote', "SELECT E'\\\\'; -- x\nDROP MATERIALIZED VIEW docker_stats_1m;"],
    ['a doubled quote in an E string', "SELECT E'a'' -- '; DROP MATERIALIZED VIEW docker_stats_1m;"],
    ['a -- in an empty-tag dollar quote', 'SELECT $$ -- $$; DROP MATERIALIZED VIEW docker_stats_1m;'],
    ['an open /* in a tagged dollar quote', 'SELECT $a$ /* $a$; DROP MATERIALIZED VIEW docker_stats_1m;'],
    ['a different tag inside a dollar quote', 'SELECT $a$ $b$ -- $b$ $a$; DROP MATERIALIZED VIEW docker_stats_1m;'],
    ['no space before a quoted name', 'DROP MATERIALIZED VIEW"docker_stats_1m";'],
    ['no space between IF EXISTS and a quoted name', 'DROP MATERIALIZED VIEW IF EXISTS"docker_stats_1m";'],
    ['a lone carriage return ending a comment', '-- x\rDROP MATERIALIZED VIEW docker_stats_1m;'],
    ['a unicode quoted name', 'DROP MATERIALIZED VIEW U&"docker_stats_1m";'],
    ['a lower case unicode quoted name with a hex escape', 'DROP MATERIALIZED VIEW public.u&"docker\\005fstats_1m";'],
    ['a unicode quoted name with a long hex escape', 'DROP MATERIALIZED VIEW U&"docker\\+00005fstats_1m";'],
  ])('reads %s', (_label, sql) => {
    expect(found(sql)).toEqual(['docker_stats_1m']);
  });

  test.each([
    ['a name after an E string that holds a comment marker', "SELECT E'\\' -- '; SELECT 1;\n-- DROP MATERIALIZED VIEW docker_stats_1m;"],
    ['a $1 parameter read as a dollar quote', 'SELECT $1, $2; -- DROP MATERIALIZED VIEW docker_stats_1m;'],
    ['a name ending in a dollar sign read as a dollar quote', 'SELECT a$$ -- $$;\nDROP MATERIALIZED VIEW staging.docker_stats_1m;'],
    ['a unicode name that decodes to another name', 'DROP MATERIALIZED VIEW U&"docker\\005fstats_1m_old";'],
    ['no space before an unquoted name', 'DROP MATERIALIZED VIEWdocker_stats_1m;'],
  ])('does not report %s', (_label, sql) => {
    expect(found(sql)).toEqual([]);
  });

  test('reads an escaped backslash before hex digits as those characters, not as an escape', () => {
    expect(droppedViews('DROP MATERIALIZED VIEW U&"a\\\\005f";', new Set(['a\\005f']))).toEqual(['a\\005f']);
    expect(droppedViews('DROP MATERIALIZED VIEW U&"a\\\\005f";', new Set(['a_']))).toEqual([]);
  });

  test('reports a drop written inside dynamic SQL, which is a real drop', () => {
    expect(found("EXECUTE 'DROP MATERIALIZED VIEW docker_stats_1m';")).toEqual(['docker_stats_1m']);
    expect(found("DO $$ BEGIN EXECUTE 'DROP MATERIALIZED VIEW IF EXISTS \"docker_stats_1m\"'; END $$;")).toEqual(['docker_stats_1m']);
  });

  test('stops reading at the end of the input without throwing', () => {
    expect(found('DROP MATERIALIZED VIEW')).toEqual([]);
    expect(found('DROP MATERIALIZED VIEW docker_stats_1m,')).toEqual(['docker_stats_1m']);
    expect(found('DROP MATERIALIZED VIEW "docker_stats_1m')).toEqual([]);
    expect(found('DROP MATERIALIZED VIEW public.')).toEqual([]);
    expect(found('DROP MATERIALIZED VIEW docker_stats_1m /* open')).toEqual(['docker_stats_1m']);
    expect(found("SELECT E'\\")).toEqual([]);
    expect(found('DROP MATERIALIZED VIEW U&"\\+ffffff"; DROP MATERIALIZED VIEW docker_stats_1m;')).toEqual(['docker_stats_1m']);
    expect(found('DROP MATERIALIZED VIEW U&"x\\+110000y\\005f"; DROP MATERIALIZED VIEW zfs_stats_1m;')).toEqual(['zfs_stats_1m']);
    expect(found('SELECT $a$ never closed')).toEqual([]);
  });
});
