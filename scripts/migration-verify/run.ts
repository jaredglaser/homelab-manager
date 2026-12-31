#!/usr/bin/env bun
/**
 * Runs migrations/ against a real TimescaleDB and asserts the result.
 *
 * Scenarios:
 *   fresh       apply every migration to an empty database, assert the schema, and that each
 *               migration numbered 056 or later, applied alone, left every rollup on a scheduled,
 *               unpaused refresh with the settings it had, and restore mode off
 *   upgrade     apply the merge-base migrations, seed data, apply the rest with the job
 *               scheduler stopped, refresh the rollups and run every policy job itself, assert
 *               nothing was lost and the aggregation rules and retention still hold, and that no
 *               migration numbered 056 or later, applied one at a time, dropped, recreated or emptied a
 *               rollup that held rows, gave an hourly one retention, or paused, unscheduled or
 *               changed a rollup's refresh policy, or turned restore mode on for the database
 *   idempotent  apply the full set twice, assert the second run applies nothing
 *   refresh-race  apply the merge-base migrations with the scheduler running, hold the stats
 *               aggregates' locks, start the refresh policy of every `_1m` rollup the new
 *               migrations drop so each registers its window and waits on them, delete those
 *               window rows in a second transaction, apply the new migrations, and commit the
 *               delete once they wait on it
 *
 * Every scenario that applies a migration refuses to start while a role-wide setting turns restore mode on, and fails when its
 * migrations leave one on, after putting each back to its value at the start, even when the scenario threw.
 *
 * The idempotent scenario relies on the migration ledger, so it cannot observe
 * whether an individual statement tolerates re-execution. That only matters if
 * the runner regains a no-transaction mode: without a rollback, a mid-file
 * failure leaves partial state and the whole file re-runs on the next boot, so
 * every statement in such a file has to be individually idempotent. No runner
 * mode and no migration has that property today.
 *
 * MIGRATION_BASE_ROOT points at a checkout of the merge-base commit. The
 * upgrade scenario imports that checkout's own migrate.ts, which resolves its
 * migrations directory relative to itself, so the pre-upgrade state is produced
 * by the runner as it existed at the base commit rather than by a reimplementation.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import type { Pool } from 'pg';
import type { DatabaseClient } from '@/lib/clients/database-client';
import { runMigrations } from '@/lib/database/migrate';
import {
  assertAggregateRegistry,
  assertAggregateTierValues,
  assertCumulativeCounters,
  assertHourlyAverageViews,
  assertIdleContainerIdentity,
  assertKeptVersionsRead,
  assertNullMetricDilution,
  assertRollupsReadable,
  assertRateRollupMatchesRaw,
  assertCompressedProxmoxChunk,
  assertProxmoxStateNotify,
  assertSessionNotify,
  assertProxmoxConnections,
  assertProxmoxConnectionWrites,
  assertProxmoxConcurrentEdit,
  assertRollupsMaterialized,
  assertRowCountsPreserved,
  assertSchema,
  assertServiceKeyBackfill,
  assertAgentKeypairs,
  assertAgentTlsCertificates,
  assertDeployedSince,
  assertFinishedRemovalCleared,
  assertNullInvariantRepair,
  assertReadInvariantConstraints,
  assertImageUpdateCheckExpansion,
  assertStoredNewestTagsCleared,
  assertLegacyRestartDeploy,
  assertServiceKeyUnification,
  assertTierColumnCoverage,
  assertWeightedRollup,
  assertZfsLegacyEntities,
  assertZfsNodeVerify,
  assertZfsLastSample,
  captureRowCounts,
  captureSourceColumns,
  fillAddedSourceColumns,
  readGovernedRollups,
  readDatabaseSettings,
  readPolicyJobs,
} from './assertions';
import { Checks } from './checks';
import { describeRestoreMode, droppedViews, migrationNumber, restoreModeRefusal, restoreModeResetCommand, restoreModeTurnedOn, ROLLUP_RULE_STARTS_AT, rollupProblems } from './rollup-ban';
import type { DatabaseSetting, GovernedRollup, RestoreModeSetting, RollupSnapshot, RollupState } from './rollup-ban';
import { FINISHED_REMOVAL, LEGACY_RESTART_DEPLOY, NULL_INVARIANT_ROWS, ROLLUP_HISTORY, ZFS_LEGACY } from './fixture';
import { createPool, poolConfig, recreateDatabase, waitForDatabase } from './db';
import { seed, seedProxmoxRates } from './seed';

type MigrationRunner = (db: DatabaseClient) => Promise<void>;

const REPO_ROOT = join(import.meta.dir, '..', '..');
const DB_PREFIX = process.env.MIGRATION_DB_PREFIX ?? 'migverify';

/**
 * A removed migration keeps its ledger row and no check below flags it, so this
 * list is all that separates a deliberate deletion from an accidental one.
 */
const ACKNOWLEDGED_REMOVALS = ['013_stack_status.sql', '019_drop_stack_status.sql'];

async function main(): Promise<void> {
  const scenario = process.argv[2];
  await waitForDatabase();
  const server = createPool('postgres');
  const settingsAtStart = await readDatabaseSettings(server);
  let failure: Error | null = null;
  try {
    await runScenario(scenario);
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
  }
  const leftOn = restoreModeTurnedOn(settingsAtStart, await readDatabaseSettings(server)).filter(setting => setting.everyDatabase);
  await resetRoleRestoreMode(server, leftOn, settingsAtStart);
  await server.end();
  if (failure !== null) throw failure;
  if (leftOn.length > 0) {
    throw new Error(
      `[${scenario}] the migrations left a role-wide setting behind: ${leftOn.map(describeRestoreMode).join('; ')}. It stops the job scheduler after a restart, so it has been put back to its value before the run.`
    );
  }
}

async function runScenario(scenario: string): Promise<void> {
  switch (scenario) {
    case 'fresh':
      await runFresh();
      break;
    case 'upgrade':
      await runUpgrade();
      break;
    case 'idempotent':
      await runIdempotent();
      break;
    case 'refresh-race':
      await runRefreshRace();
      break;
    default:
      throw new Error(`Unknown scenario "${scenario ?? ''}". Use fresh, upgrade, idempotent or refresh-race.`);
  }
}

async function runFresh(): Promise<void> {
  const checks = new Checks('fresh');
  const pool = await freshDatabase('fresh');
  try {
    const files = migrationFiles(REPO_ROOT);
    await applyCheckingRollupRule(pool, checks, files, files);
    await runMigrations(asDatabaseClient(pool));

    const applied = await appliedMigrations(pool);
    checks.sameSet('every migration file was applied', applied, files);

    await assertSchema(pool, checks);
    await assertReadInvariantConstraints(pool, checks);
    await assertAggregateRegistry(pool, checks);
    assertRollupsReadable(checks, (await readGovernedRollups(pool)).unreadable);
    await assertKeptVersionsRead(pool, checks);
    await assertTierColumnCoverage(pool, checks);
    await assertAgentTlsCertificates(pool, checks);
    await assertAgentKeypairs(pool, checks);
    await assertZfsNodeVerify(pool, checks);
    await assertZfsLastSample(pool, checks);
    await assertProxmoxStateNotify(pool, checks);
    await assertSessionNotify(pool, checks);
    // The concurrent-edit check counts lock waiters in the database, so a scheduled job waiting on a lock would read as the edit.
    await stopBackgroundJobs(pool);
    await assertProxmoxConnections(pool, checks);
    await assertProxmoxConnectionWrites(pool, checks);
    await assertProxmoxConcurrentEdit(pool, checks);
    checks.report();
  } finally {
    await pool.end();
  }
}

async function runUpgrade(): Promise<void> {
  const checks = new Checks('upgrade');
  const baseRoot = process.env.MIGRATION_BASE_ROOT;
  const pool = await freshDatabase('upgrade');

  try {
    const baseFiles = baseRoot ? migrationFiles(baseRoot) : migrationFiles(REPO_ROOT);
    const headFiles = migrationFiles(REPO_ROOT);
    const added = headFiles.filter(file => !baseFiles.includes(file));
    const removed = baseFiles.filter(file => !headFiles.includes(file));

    console.info(
      `[upgrade] base has ${baseFiles.length} migrations, head has ${headFiles.length}` +
        ` (added: ${added.join(', ') || 'none'}; removed: ${removed.join(', ') || 'none'})`
    );
    if (!baseRoot) {
      console.info('[upgrade] MIGRATION_BASE_ROOT unset, base and head are the same revision');
    }

    checks.sameSet(
      'every removed migration is acknowledged',
      removed.filter(file => !ACKNOWLEDGED_REMOVALS.includes(file)),
      []
    );

    const baseRunner = baseRoot ? await loadBaseRunner(baseRoot) : runMigrations;
    await baseRunner(asDatabaseClient(pool));
    const ledgerBefore = await appliedMigrations(pool);
    checks.sameSet('base revision applied its own migrations', ledgerBefore, baseFiles);

    await seed(pool);
    const baseColumns = await captureSourceColumns(pool);
    const before = await captureRowCounts(pool);
    console.info(`[upgrade] seeded ${Object.values(before).reduce((a, b) => a + b, 0)} rows`);

    // The head migrations add retention, which would drop the seeded history mid-assertion, and a
    // scheduled drop of a compressed chunk takes its locks in the opposite order to a query reading it.
    await stopBackgroundJobs(pool);
    await applyCheckingRollupRule(pool, checks, headFiles, added);
    await runMigrations(asDatabaseClient(pool));
    const ledgerAfter = await appliedMigrations(pool);
    checks.containsAll('head migrations are all recorded', ledgerAfter, headFiles);
    checks.sameSet(
      'upgrade applied exactly the new migrations',
      ledgerAfter.filter(name => !ledgerBefore.includes(name)),
      added
    );

    const after = await captureRowCounts(pool);
    assertRowCountsPreserved(before, after, checks);
    await assertCompressedProxmoxChunk(pool, checks);

    await assertSchema(pool, checks);
    await assertReadInvariantConstraints(pool, checks);
    if (before[LEGACY_RESTART_DEPLOY.countLabel] !== undefined) {
      await assertLegacyRestartDeploy(pool, checks);
    }
    if (FINISHED_REMOVAL.countLabel in before) {
      await assertFinishedRemovalCleared(pool, checks);
    }
    if (before[NULL_INVARIANT_ROWS.countLabel] !== undefined) {
      await assertNullInvariantRepair(pool, checks);
    }
    await assertIdleContainerIdentity(pool, checks);
    await fillAddedSourceColumns(pool, checks, baseColumns);

    // Seeded only now: the base schema has no rate columns. After the row-count snapshot, so the
    // preserved-row checks compare like with like.
    await seedProxmoxRates(pool);

    assertRollupsReadable(checks, (await refreshRollups(pool)).unreadable);

    // Registry and column coverage first: they name the views every later assertion queries by
    // interpolation, so a missing or renamed one reports as a failed check instead of a throw.
    await assertAggregateRegistry(pool, checks);
    await assertKeptVersionsRead(pool, checks);
    await assertTierColumnCoverage(pool, checks);
    await assertRollupsMaterialized(pool, checks);
    await assertWeightedRollup(pool, checks);
    await assertCumulativeCounters(pool, checks);
    await assertNullMetricDilution(pool, checks);
    await assertAggregateTierValues(pool, checks);
    await assertHourlyAverageViews(pool, checks);
    // Once 054 is in the base, the seeded legacy rows are never rewritten, so there is nothing to assert.
    if (added.includes(ZFS_LEGACY.migration)) {
      await assertZfsLegacyEntities(pool, checks);
    }
    await assertSessionNotify(pool, checks);
    await assertRateRollupMatchesRaw(pool, checks);
    await assertProxmoxStateNotify(pool, checks);
    await assertDeployedSince(pool, checks);

    const backfillSql = readFileSync(
      join(REPO_ROOT, 'migrations', '037_backfill_container_service_keys.sql'),
      'utf-8'
    );
    await assertServiceKeyBackfill(pool, checks, backfillSql);

    const unifySql = readFileSync(
      join(REPO_ROOT, 'migrations', '038_unify_container_service_keys.sql'),
      'utf-8'
    );
    await assertServiceKeyUnification(pool, checks, unifySql);
    await assertAgentTlsCertificates(pool, checks);
    await assertAgentKeypairs(pool, checks);
    // A base predating 042 seeds no image_update_checks rows, so there is no
    // expansion to assert. Every later base seeds rows the assertion reads.
    if (baseFiles.includes('042_image_update_checks.sql')) {
      await assertImageUpdateCheckExpansion(pool, checks);
      await assertStoredNewestTagsCleared(
        pool,
        checks,
        readFileSync(join(REPO_ROOT, 'migrations', '059_clear_latest_overall_tag.sql'), 'utf-8')
      );
    }
    const beforeRetention = await countOldRows(pool);
    await runPolicyJobs(pool, checks);
    assertRetentionOutcome(beforeRetention, await countOldRows(pool), checks);
    checks.report();
  } finally {
    await pool.end();
  }
}

async function runIdempotent(): Promise<void> {
  const checks = new Checks('idempotent');
  const pool = await freshDatabase('idempotent');
  try {
    await runMigrations(asDatabaseClient(pool));
    const first = await migrationLedger(pool);
    checks.equal('first run applied every migration', first.length, migrationFiles(REPO_ROOT).length);

    await runMigrations(asDatabaseClient(pool));
    const second = await migrationLedger(pool);

    checks.equal('second run applied nothing new', second.length, first.length);
    checks.sameSet(
      'second run left the ledger unchanged',
      second.map(entry => `${entry.name}@${entry.executedAt}`),
      first.map(entry => `${entry.name}@${entry.executedAt}`)
    );

    checks.report();
  } finally {
    await pool.end();
  }
}

const STATS_SOURCES = ['docker_stats', 'zfs_stats', 'proxmox_stats'];

/**
 * A refresh policy that starts while a migration holds the aggregate locks registers its window, waits,
 * and then races the migration over that registration when the migration drops the aggregate. The
 * window is a few milliseconds when left to the scheduler, so this scenario holds it open.
 */
async function runRefreshRace(): Promise<void> {
  const checks = new Checks('refresh-race');
  const baseRoot = process.env.MIGRATION_BASE_ROOT;
  const added = baseRoot
    ? migrationFiles(REPO_ROOT).filter(file => !migrationFiles(baseRoot).includes(file))
    : [];
  if (!baseRoot || added.length === 0) {
    console.info('[refresh-race] no migrations added since the merge base, nothing to apply');
    return;
  }
  const raceViews = droppedRollups(added);
  if (raceViews.length === 0) {
    console.info('[refresh-race] the added migrations drop no rollup a refresh policy could be running on');
    return;
  }

  const pool = await freshDatabase('refreshrace');
  const migration = new Client(poolConfig(pool));
  const gate = new Client(poolConfig(pool));
  try {
    await (await loadBaseRunner(baseRoot))(asDatabaseClient(pool));
    await seed(pool);
    // Refreshed up to now first, so the rows inserted next land below the invalidation threshold:
    // a refresh with no invalidation inside its window returns before it takes a lock.
    for (const source of STATS_SOURCES) {
      // A bind parameter would send the CALL over the extended protocol, inside a transaction block.
      await pool.query(`CALL refresh_continuous_aggregate('${source}_1m', now() - INTERVAL '6 hours', now())`);
    }
    for (const source of STATS_SOURCES) {
      await pool.query(
        `INSERT INTO ${source}
         SELECT (jsonb_populate_record(NULL::${source}, to_jsonb(latest) || jsonb_build_object('time', now() - INTERVAL '10 minutes'))).*
         FROM (SELECT * FROM ${source} ORDER BY time DESC LIMIT 1) latest`
      );
    }

    await migration.connect();
    await migration.query('BEGIN');
    for (const source of STATS_SOURCES) {
      for (const relation of [`${source}_1h_avg`, `${source}_1h`, `${source}_1m`]) {
        const exists = await migration.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [relation]);
        if (exists.rows[0]?.found) await migration.query(`LOCK TABLE ${relation} IN ACCESS EXCLUSIVE MODE`);
        const mat = await migration.query<{ name: string }>(
          `SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) AS name
           FROM timescaledb_information.continuous_aggregates WHERE view_name = $1`,
          [relation]
        );
        if (mat.rows[0]) await migration.query(`LOCK TABLE ${mat.rows[0].name} IN ACCESS EXCLUSIVE MODE`);
      }
      await migration.query(`LOCK TABLE ${source} IN ACCESS EXCLUSIVE MODE`);
    }

    const refreshPids: number[] = [];
    for (const view of raceViews) {
      const held = await startRefreshPolicy(pool, view);
      checks.record(`the ${view} refresh policy is held inside its refresh`, 'pid' in held, 'reason' in held ? held.reason : '');
      if ('pid' in held) refreshPids.push(held.pid);
    }
    if (refreshPids.length < raceViews.length) {
      await migration.query('ROLLBACK');
      checks.report();
      return;
    }

    // The refresh deletes its own window row when it ends or is cancelled, which is the delete a migration's
    // drop collides with. Deleting it here and committing once the migration waits on it loses every run.
    const migrationPid = (await migration.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await gate.connect();
    const gatePid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await gate.query('BEGIN');
    await gate.query(`DELETE FROM ${REFRESH_RANGES} WHERE pid = ANY($1::int[])`, [refreshPids]);

    let applied = false;
    const applying = (async () => {
      for (const file of added) {
        try {
          await migration.query(readFileSync(join(REPO_ROOT, 'migrations', file), 'utf-8'));
          checks.record(`${file} applies while a refresh policy is mid-run`, true);
        } catch (err) {
          checks.record(`${file} applies while a refresh policy is mid-run`, false, err instanceof Error ? err.message : String(err));
          return;
        }
      }
    })().finally(() => {
      applied = true;
    });
    const waited = await migrationWaitsOn(pool, { migration: migrationPid, refreshes: refreshPids, gate: gatePid }, () => applied);
    console.info(`[refresh-race] the migration ${waited ? 'waited on' : 'never reached'} the refresh's own delete`);
    await gate.query('COMMIT');
    await applying;
    await migration.query('ROLLBACK');
    checks.report();
  } finally {
    await gate.end().catch(() => undefined);
    await migration.end().catch(() => undefined);
    await pool.end();
  }
}

const REFRESH_RANGES = '_timescaledb_catalog.continuous_aggs_jobs_refresh_ranges';

/**
 * The `_1m` rollups the added migrations drop. Only those can be caught mid-refresh: the scenario's
 * inserts invalidate a raw table, and a `_1h` refresh with nothing invalidated returns before it locks.
 */
function droppedRollups(added: string[]): string[] {
  const candidates = new Set(STATS_SOURCES.map(source => `${source}_1m`));
  const dropped = new Set<string>();
  for (const file of added) {
    const sql = readFileSync(join(REPO_ROOT, 'migrations', file), 'utf-8');
    for (const view of droppedViews(sql, candidates)) dropped.add(view);
  }
  return [...dropped].sort((a, b) => a.localeCompare(b));
}

/** Starts the view's refresh policy now and waits until it has registered its window and blocks on a lock. */
async function startRefreshPolicy(pool: Pool, view: string): Promise<{ pid: number } | { reason: string }> {
  const catalog = await pool.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [REFRESH_RANGES]);
  if (!catalog.rows[0]?.found) {
    return { reason: `${REFRESH_RANGES} does not exist in this TimescaleDB, so the scenario no longer reproduces the race` };
  }
  const job = await pool.query<{ job_id: number; application_name: string }>(
    `SELECT job_id, application_name FROM timescaledb_information.jobs
     WHERE proc_name = 'policy_refresh_continuous_aggregate' AND hypertable_name = $1`,
    [view]
  );
  const found = job.rows.at(0);
  if (!found) return { reason: `no refresh policy on ${view}` };
  await pool.query(`SELECT alter_job(${Number(found.job_id)}, next_start => now())`);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const held = await pool.query<{ pid: number }>(
      `SELECT a.pid FROM pg_stat_activity a
       JOIN ${REFRESH_RANGES} r ON r.pid = a.pid AND r.job_id = $2
       WHERE a.datname = current_database() AND a.application_name = $1 AND a.wait_event_type = 'Lock'`,
      [found.application_name, found.job_id]
    );
    const pid = held.rows.at(0)?.pid;
    if (pid !== undefined) return { pid };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { reason: `the ${view} refresh policy never registered its window and blocked within 30 seconds` };
}

/**
 * True once the migration waits on the gate, directly or through a cancelled refresh it waits on, and
 * false if it finishes or 30 seconds pass first.
 */
async function migrationWaitsOn(
  pool: Pool,
  pids: { migration: number; refreshes: number[]; gate: number },
  finished: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 300 && !finished(); attempt += 1) {
    const waits = await pool.query<{ waits: boolean }>(
      `SELECT $3::int = ANY(pg_blocking_pids($1))
           OR EXISTS (
             SELECT 1 FROM unnest($2::int[]) AS refresh(pid)
             WHERE refresh.pid = ANY(pg_blocking_pids($1)) AND $3::int = ANY(pg_blocking_pids(refresh.pid))
           ) AS waits`,
      [pids.migration, pids.refreshes, pids.gate]
    );
    if (waits.rows[0]?.waits) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/** The refresh policies only reach 6 hours and 3 days back, so every rollup is refreshed over all of its source here, parents first. */
async function refreshRollups(pool: Pool): Promise<{ governed: GovernedRollup[]; unreadable: string[] }> {
  const { governed, unreadable } = await readGovernedRollups(pool);
  for (const rollup of governed) {
    if (!rollup.readable || rollup.sourceTimeColumn === null || rollup.bucketSeconds === null) continue;
    try {
      // A refresh rounds its window in to whole buckets, so a window opening at the oldest row skips that row's bucket.
      const start = await pool.query<{ start: Date | null }>(
        `SELECT min(${rollup.sourceTimeColumn}) - make_interval(secs => 2 * $1::float8) AS start FROM ${rollup.source}`,
        [rollup.bucketSeconds]
      );
      const startAt = start.rows[0]?.start;
      if (!startAt) continue;
      // A bind parameter would send the CALL over the extended protocol, inside a transaction block.
      await pool.query(`CALL refresh_continuous_aggregate('${rollup.view.replaceAll("'", "''")}', '${startAt.toISOString()}'::timestamptz, now())`);
    } catch (error) {
      unreadable.push(`${rollup.view} could not be refreshed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { governed, unreadable };
}

/** Every chunk here is created during the run, so without this a `created_before` cutoff as short as an hour matches none of them. */
async function backdateChunkCreation(pool: Pool, governed: readonly GovernedRollup[]): Promise<void> {
  await pool.query(
    `UPDATE _timescaledb_catalog.chunk c SET creation_time = now() - make_interval(days => $2)
     FROM _timescaledb_catalog.hypertable h
     WHERE c.hypertable_id = h.id AND format('%I.%I', h.schema_name, h.table_name) = ANY($1::text[])`,
    [[...new Set(governed.flatMap(rollup => [rollup.root, rollup.materialization]))], Math.max(...ROLLUP_HISTORY.ageDays)]
  );
}

async function readRollupStates(pool: Pool, governed: readonly GovernedRollup[]): Promise<Map<string, RollupState>> {
  const states = new Map<string, RollupState>();
  for (const rollup of governed) {
    const count = await pool.query<{ rows: string }>(`SELECT count(*) AS rows FROM ${rollup.materialization}`);
    states.set(rollup.materialization, { view: rollup.view, root: rollup.root, rows: Number(count.rows[0]?.rows) });
  }
  return states;
}

/** Refreshes every rollup over all of its source first, so a migration that empties one has rows to lose. */
async function captureRollups(pool: Pool): Promise<{ snapshot: RollupSnapshot; unreadable: string[] }> {
  const { governed, unreadable } = await refreshRollups(pool);
  await backdateChunkCreation(pool, governed);
  return { snapshot: { states: await readRollupStates(pool, governed), jobs: await readPolicyJobs(pool) }, unreadable };
}

/**
 * Applies the chosen head migrations through the head's own runner, pointed at a directory holding only
 * those files, so a pre-rule rebuild is not blamed on a later file and each later file is checked alone.
 */
async function applyHeadMigrations(headFiles: readonly string[], include: (file: string) => boolean, db: DatabaseClient): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'migration-verify-'));
  try {
    for (const file of headFiles.filter(include)) {
      symlinkSync(join(REPO_ROOT, 'migrations', file), join(scratch, file));
    }
    await runMigrations(db, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Applies the files before the rule together, then each later one from `files` alone, checking every rollup after it. */
async function applyCheckingRollupRule(pool: Pool, checks: Checks, headFiles: readonly string[], files: readonly string[]): Promise<void> {
  const governedFiles = files.filter(file => migrationNumber(file) >= ROLLUP_RULE_STARTS_AT);
  if (governedFiles.length === 0) return;
  await applyHeadMigrations(headFiles, file => migrationNumber(file) < ROLLUP_RULE_STARTS_AT, asDatabaseClient(pool));
  for (const file of governedFiles) {
    const before = await captureRollups(pool);
    const settingsBefore = await readDatabaseSettings(pool);
    await applyHeadMigrations(headFiles, name => name <= file, asDatabaseClient(pool));
    const restoreMode = restoreModeTurnedOn(settingsBefore, await readDatabaseSettings(pool));
    await resetRoleRestoreMode(pool, restoreMode, settingsBefore);
    const { governed, unreadable } = await readGovernedRollups(pool);
    const after = { states: await readRollupStates(pool, governed), jobs: await readPolicyJobs(pool) };
    const problems = [
      ...new Set([...before.unreadable, ...rollupProblems(before.snapshot, after, governed), ...unreadable, ...restoreMode.map(describeRestoreMode)]),
    ];
    checks.record(`${file} keeps every stats rollup, its rows and its refresh policy, and restore mode off`, problems.length === 0, problems.join('; '));
    if (problems.length > 0) checks.report();
  }
}

/** A role-wide setting outlives the test database, so one a failing file turned on would stop every scheduler on the server after its next restart. */
async function resetRoleRestoreMode(pool: Pool, turnedOn: readonly RestoreModeSetting[], before: readonly DatabaseSetting[]): Promise<void> {
  for (const setting of turnedOn) {
    const command = restoreModeResetCommand(setting, before);
    if (command !== null) await pool.query(command);
  }
}

async function stopBackgroundJobs(pool: Pool): Promise<void> {
  await pool.query('SELECT _timescaledb_functions.stop_background_workers()');
}

const POLICY_JOBS = [
  { proc: 'policy_refresh_continuous_aggregate', label: 'refresh' },
  { proc: 'policy_compression', label: 'compression' },
  { proc: 'policy_retention', label: 'retention' },
] as const;

/** With the scheduler stopped, a policy that fails shows up here or nowhere. */
async function runPolicyJobs(pool: Pool, checks: Checks): Promise<void> {
  for (const { proc, label } of POLICY_JOBS) {
    const jobs = await pool.query<{ job_id: number; target: string }>(
      `SELECT j.job_id, COALESCE(ca.view_name, j.hypertable_name) AS target
       FROM timescaledb_information.jobs j
       LEFT JOIN timescaledb_information.continuous_aggregates ca
         ON ca.materialization_hypertable_schema = j.hypertable_schema
        AND ca.materialization_hypertable_name = j.hypertable_name
       WHERE j.proc_name = $1
       ORDER BY j.job_id`,
      [proc]
    );
    checks.equal(`the migrations installed ${label} policies`, jobs.rows.length > 0, true);
    for (const job of jobs.rows) {
      try {
        await pool.query(`CALL run_job(${Number(job.job_id)})`);
        checks.record(`${label} on ${job.target} runs`, true);
      } catch (err) {
        checks.record(`${label} on ${job.target} runs`, false, err instanceof Error ? err.message : String(err));
      }
    }
  }
}

interface OldRowCounts {
  raw: number;
  minute: number;
  hourly: number;
}

/** Retention drops whole chunks, so only rows a full chunk past the cutoff are certain to be gone. */
async function countOldRows(pool: Pool): Promise<OldRowCounts> {
  const counts: OldRowCounts = { raw: 0, minute: 0, hourly: 0 };
  for (const source of ['docker_stats', 'zfs_stats', 'proxmox_stats']) {
    const row = await pool.query<{ raw: string; minute: string; hourly: string }>(
      `SELECT
         (SELECT count(*) FROM ${source} WHERE time < now() - INTERVAL '25 hours') AS raw,
         (SELECT count(*) FROM ${source}_1m WHERE time < now() - INTERVAL '31 days') AS minute,
         (SELECT count(*) FROM ${source}_1h WHERE time < now() - INTERVAL '30 days') AS hourly`
    );
    counts.raw += Number(row.rows[0]?.raw);
    counts.minute += Number(row.rows[0]?.minute);
    counts.hourly += Number(row.rows[0]?.hourly);
  }
  return counts;
}

function assertRetentionOutcome(before: OldRowCounts, after: OldRowCounts, checks: Checks): void {
  checks.equal('the fixture holds raw, _1m and _1h rows past retention', before.raw > 0 && before.minute > 0 && before.hourly > 0, true);
  checks.equal('raw retention dropped rows older than 24 hours', after.raw, 0);
  checks.equal('_1m retention dropped rows older than 30 days', after.minute, 0);
  checks.equal('_1h kept every row older than 30 days', after.hourly, before.hourly);
}

async function readServerRestoreMode(pool: Pool): Promise<string | null> {
  try {
    const result = await pool.query<{ setting: string | null }>(
      `SELECT setting FROM pg_file_settings WHERE name = 'timescaledb.restoring' AND error IS NULL ORDER BY seqno DESC LIMIT 1`
    );
    return result.rows[0]?.setting ?? null;
  } catch {
    return null;
  }
}

async function freshDatabase(suffix: string): Promise<Pool> {
  const name = `${DB_PREFIX}_${suffix}`;
  await recreateDatabase(name);
  const pool = createPool(name);
  // Restore mode switches TimescaleDB's hooks off, so the first continuous aggregate fails with a parser error that names nothing.
  const session = await pool.query<{ restoring: string | null; role: string }>(
    `SELECT current_setting('timescaledb.restoring', true) AS restoring, current_user::text AS role`
  );
  const { restoring, role } = session.rows[0] ?? { restoring: null, role: 'unknown' };
  const refusal = restoreModeRefusal(role, restoring === 'on', await readDatabaseSettings(pool), await readServerRestoreMode(pool));
  if (refusal !== null) {
    await pool.end();
    throw new Error(refusal);
  }
  return pool;
}

async function loadBaseRunner(baseRoot: string): Promise<MigrationRunner> {
  const modulePath = pathToFileURL(join(baseRoot, 'src', 'lib', 'database', 'migrate.ts')).href;
  const loaded = (await import(modulePath)) as { runMigrations?: MigrationRunner };
  if (typeof loaded.runMigrations !== 'function') {
    throw new Error(`No runMigrations export found at ${modulePath}`);
  }
  return loaded.runMigrations;
}

function migrationFiles(root: string): string[] {
  return readdirSync(join(root, 'migrations'))
    .filter(file => file.endsWith('.sql'))
    .sort();
}

async function appliedMigrations(pool: Pool): Promise<string[]> {
  const result = await pool.query('SELECT name FROM migrations ORDER BY id');
  return result.rows.map(row => row.name as string);
}

async function migrationLedger(pool: Pool): Promise<Array<{ name: string; executedAt: string }>> {
  const result = await pool.query('SELECT name, executed_at FROM migrations ORDER BY id');
  return result.rows.map(row => ({
    name: row.name as string,
    executedAt: new Date(row.executed_at).toISOString(),
  }));
}

function asDatabaseClient(pool: Pool): DatabaseClient {
  return { getPool: () => pool } as unknown as DatabaseClient;
}

await main();
