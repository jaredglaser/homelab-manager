#!/usr/bin/env bun
/**
 * Runs migrations/ against a real TimescaleDB and asserts the result.
 *
 * Scenarios:
 *   fresh       apply every migration to an empty database, assert the schema
 *   upgrade     apply the merge-base migrations, seed data, stop the job scheduler, fill the
 *               rollups and compress the oldest chunk of each, apply the rest, assert every
 *               rolled-up row survived, refresh the rollups and run every policy job itself,
 *               assert nothing was lost and the aggregation rules and retention still hold
 *   idempotent  apply the full set twice, assert the second run applies nothing
 *   refresh-race  apply the merge-base migrations with the scheduler running, hold the stats
 *               aggregates' locks, start the proxmox_stats_1m refresh policy so it registers its
 *               window and waits on them, delete that window row in a second transaction, apply
 *               the new migrations, and commit the delete once they wait on it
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
import { readdirSync, readFileSync } from 'node:fs';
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
  assertNullMetricDilution,
  assertRateRollupMatchesRaw,
  assertCompressedProxmoxChunk,
  assertProxmoxStateNotify,
  assertProxmoxConnections,
  assertProxmoxConnectionWrites,
  assertProxmoxConcurrentEdit,
  assertRollupsMaterialized,
  assertRollupRowsPreserved,
  assertRowCountsPreserved,
  assertSchema,
  assertServiceKeyBackfill,
  assertAgentTlsCertificates,
  assertNullInvariantRepair,
  assertReadInvariantConstraints,
  assertImageUpdateCheckExpansion,
  assertLegacyRestartDeploy,
  assertServiceKeyUnification,
  assertTierColumnCoverage,
  assertWeightedRollup,
  captureRollupRows,
  captureRowCounts,
  type RollupSnapshot,
} from './assertions';
import { Checks } from './checks';
import { LEGACY_RESTART_DEPLOY, NULL_INVARIANT_ROWS } from './fixture';
import { createPool, poolConfig, recreateDatabase, waitForDatabase } from './db';
import { seed, seedProxmoxRates, seedRollupHistory } from './seed';

type MigrationRunner = (db: DatabaseClient) => Promise<void>;

const REPO_ROOT = join(import.meta.dir, '..', '..');
const DB_PREFIX = process.env.MIGRATION_DB_PREFIX ?? 'migverify';

/**
 * A removed migration keeps its ledger row and no check below flags it, so this
 * list is all that separates a deliberate deletion from an accidental one.
 */
const ACKNOWLEDGED_REMOVALS = ['013_stack_status.sql', '019_drop_stack_status.sql'];

/** A migration that rebuilds or drops a rollup on purpose needs an entry, or the upgrade scenario fails on the lost history. */
const ROLLUP_REBUILDS: Record<string, string[]> = {
  '052_proxmox_rates_and_collector_state.sql': ['proxmox_stats_1m', 'proxmox_stats_1h'],
};

const ROLLUP_STATEMENT = /\b(CREATE|DROP)\s+MATERIALIZED\s+VIEW\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:public\.)?"?(\w+)"?/gi;

function rollupStatements(file: string): Array<{ create: boolean; view: string }> {
  const sql = readFileSync(join(REPO_ROOT, 'migrations', file), 'utf-8').replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '');
  return [...sql.matchAll(ROLLUP_STATEMENT)].map(match => ({
    create: match[1].toUpperCase() === 'CREATE',
    view: match[2].toLowerCase(),
  }));
}

function invalidRollupRebuilds(headFiles: string[], added: string[], atBase: RollupSnapshot): string[] {
  const everCreated = new Set(headFiles.flatMap(rollupStatements).filter(statement => statement.create).map(statement => statement.view));
  return Object.entries(ROLLUP_REBUILDS).flatMap(([file, views]) => {
    if (!headFiles.includes(file)) return [`${file} is not a migration`];
    const touched = new Set(rollupStatements(file).map(statement => statement.view));
    return views.flatMap(view => [
      ...(everCreated.has(view) ? [] : [`${view} (${file}) is not a rollup any migration creates`]),
      ...(touched.has(view) ? [] : [`${file} neither drops nor creates ${view}`]),
      // Only an added migration's views are checked against the base: a tier dropped for good is a rollup at no later base.
      ...(added.includes(file) && !(view in atBase) ? [`${view} (${file}) is not a rollup at the merge base`] : []),
    ]);
  });
}

/** A renamed or dropped view fails its assertion as a check, so the run still reports the rollup comparison that names it. */
async function failOnMissingRelation(checks: Checks, name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code !== '42P01' && code !== '42703') throw err;
    checks.record(`${name} finds every relation and column it reads`, false, (err as Error).message);
  }
}

async function main(): Promise<void> {
  const scenario = process.argv[2];
  await waitForDatabase();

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
    await runMigrations(asDatabaseClient(pool));

    const applied = await appliedMigrations(pool);
    checks.sameSet('every migration file was applied', applied, migrationFiles(REPO_ROOT));

    await assertSchema(pool, checks);
    await assertReadInvariantConstraints(pool, checks);
    await assertAggregateRegistry(pool, checks);
    await assertTierColumnCoverage(pool, checks);
    await assertAgentTlsCertificates(pool, checks);
    await assertProxmoxStateNotify(pool, checks);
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
    const before = await captureRowCounts(pool);
    console.info(`[upgrade] seeded ${Object.values(before).reduce((a, b) => a + b, 0)} rows`);

    // The head migrations add retention, which would drop the seeded history mid-assertion, and a
    // scheduled drop of a compressed chunk takes its locks in the opposite order to a query reading it.
    await stopBackgroundJobs(pool);
    await seedRollupHistory(pool);
    await refreshRollups(pool, checks);
    await compressOldestRollupChunks(pool, checks);
    const rollupsBefore = await captureRollupRows(pool);
    const badRebuilds = invalidRollupRebuilds(headFiles, added, rollupsBefore);
    checks.record('every ROLLUP_REBUILDS entry names a migration that drops or creates that rollup', badRebuilds.length === 0, badRebuilds.join('; '));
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
    // Before the refresh below, which would refill a tier the migrations emptied.
    assertRollupRowsPreserved(
      rollupsBefore,
      await captureRollupRows(pool, rollupsBefore),
      added.flatMap(file => ROLLUP_REBUILDS[file] ?? []).flatMap(view => [view, `${view} materialization`, `${view}_avg`]),
      checks
    );
    const guarded = (assert: (db: Pool, results: Checks) => Promise<void>) =>
      failOnMissingRelation(checks, assert.name, () => assert(pool, checks));
    await guarded(assertCompressedProxmoxChunk);

    await guarded(assertSchema);
    await guarded(assertReadInvariantConstraints);
    if (before[LEGACY_RESTART_DEPLOY.countLabel] !== undefined) {
      await guarded(assertLegacyRestartDeploy);
    }
    if (before[NULL_INVARIANT_ROWS.countLabel] !== undefined) {
      await guarded(assertNullInvariantRepair);
    }
    await guarded(assertIdleContainerIdentity);

    // Seeded only now: the base schema has no rate columns. After the row-count snapshot, so the
    // preserved-row checks compare like with like.
    await seedProxmoxRates(pool);

    await refreshRollups(pool, checks);

    await guarded(assertAggregateRegistry);
    await guarded(assertTierColumnCoverage);
    await guarded(assertRollupsMaterialized);
    await guarded(assertWeightedRollup);
    await guarded(assertCumulativeCounters);
    await guarded(assertNullMetricDilution);
    await guarded(assertAggregateTierValues);
    await guarded(assertHourlyAverageViews);
    await guarded(assertRateRollupMatchesRaw);
    await guarded(assertProxmoxStateNotify);

    const backfillSql = readFileSync(
      join(REPO_ROOT, 'migrations', '037_backfill_container_service_keys.sql'),
      'utf-8'
    );
    await failOnMissingRelation(checks, 'assertServiceKeyBackfill', () => assertServiceKeyBackfill(pool, checks, backfillSql));

    const unifySql = readFileSync(
      join(REPO_ROOT, 'migrations', '038_unify_container_service_keys.sql'),
      'utf-8'
    );
    await failOnMissingRelation(checks, 'assertServiceKeyUnification', () => assertServiceKeyUnification(pool, checks, unifySql));
    await guarded(assertAgentTlsCertificates);
    // A base predating 042 seeds no image_update_checks rows, so there is no
    // expansion to assert. Every later base seeds rows the assertion reads.
    if (baseFiles.includes('042_image_update_checks.sql')) {
      await guarded(assertImageUpdateCheckExpansion);
    }
    await failOnMissingRelation(checks, 'retention', async () => {
      const beforeRetention = await countOldRows(pool);
      await runPolicyJobs(pool, checks);
      assertRetentionOutcome(beforeRetention, await countOldRows(pool), checks);
    });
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

    const held = await startRefreshPolicy(pool, RACE_VIEW);
    checks.record(`the ${RACE_VIEW} refresh policy is held inside its refresh`, 'pid' in held, 'reason' in held ? held.reason : '');
    if (!('pid' in held)) {
      await migration.query('ROLLBACK');
      checks.report();
      return;
    }

    // The refresh deletes its own window row when it ends or is cancelled, which is the delete 052's
    // drop collides with. Deleting it here and committing once the migration waits on it loses every run.
    const migrationPid = (await migration.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await gate.connect();
    const gatePid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await gate.query('BEGIN');
    await gate.query(`DELETE FROM ${REFRESH_RANGES} WHERE pid = $1`, [held.pid]);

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
    const waited = await migrationWaitsOn(pool, { migration: migrationPid, refresh: held.pid, gate: gatePid }, () => applied);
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

const RACE_VIEW = 'proxmox_stats_1m';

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
 * True once the migration waits on the gate, directly or through the cancelled refresh it waits on, and
 * false if it finishes or 30 seconds pass first.
 */
async function migrationWaitsOn(
  pool: Pool,
  pids: { migration: number; refresh: number; gate: number },
  finished: () => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 300 && !finished(); attempt += 1) {
    const waits = await pool.query<{ waits: boolean }>(
      `SELECT $3::int = ANY(pg_blocking_pids($1))
           OR ($2::int = ANY(pg_blocking_pids($1)) AND $3::int = ANY(pg_blocking_pids($2))) AS waits`,
      [pids.migration, pids.refresh, pids.gate]
    );
    if (waits.rows[0]?.waits) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

/** The refresh policies only reach 6 hours and 3 days back, so the seeded history is rolled up here. */
async function refreshRollups(pool: Pool, checks: Checks): Promise<void> {
  // Depth orders each rollup after the one it reads, or a hierarchical tier rolls up an empty source.
  const rollups = await pool.query<{ view: string; source: string; time_column: string | null }>(
    `WITH RECURSIVE ca AS (
       SELECT view_name, format('%I.%I', hypertable_schema, hypertable_name) AS source,
         (SELECT format('%I', d.column_name) FROM timescaledb_information.dimensions d
          WHERE d.hypertable_schema = c.hypertable_schema AND d.hypertable_name = c.hypertable_name
            AND d.dimension_type = 'Time' ORDER BY d.dimension_number LIMIT 1) AS time_column,
         hypertable_schema, hypertable_name, materialization_hypertable_schema, materialization_hypertable_name
       FROM timescaledb_information.continuous_aggregates c
     ), tiers AS (
       SELECT ca.*, 0 AS depth FROM ca
       WHERE NOT EXISTS (
         SELECT 1 FROM ca parent
         WHERE parent.materialization_hypertable_schema = ca.hypertable_schema
           AND parent.materialization_hypertable_name = ca.hypertable_name)
       UNION ALL
       SELECT ca.*, tiers.depth + 1 FROM ca
       JOIN tiers ON ca.hypertable_schema = tiers.materialization_hypertable_schema
         AND ca.hypertable_name = tiers.materialization_hypertable_name
     )
     SELECT view_name AS view, source, time_column FROM tiers ORDER BY depth, view_name`
  );
  for (const { view, source, time_column: timeColumn } of rollups.rows) {
    if (!timeColumn) {
      checks.record(`${view} reads a source with a time dimension to refresh from`, false, `${source} has none`);
      continue;
    }
    const start = await pool.query<{ start: Date | null }>(`SELECT min(${timeColumn}) AS start FROM ${source}`);
    const startAt = start.rows[0]?.start;
    if (!startAt) continue;
    // A bind parameter would send the CALL over the extended protocol, inside a transaction block.
    await pool.query(`CALL refresh_continuous_aggregate('${view}', '${startAt.toISOString()}'::timestamptz, now())`);
  }
}

interface RollupChunk {
  chunk: string;
  compressed: boolean;
  pastSixtyDays: boolean;
  rows: number;
}

async function rollupChunks(pool: Pool, view: string): Promise<RollupChunk[]> {
  const chunks = await pool.query<{ chunk: string; compressed: boolean; past_sixty_days: boolean }>(
    `SELECT format('%I.%I', c.chunk_schema, c.chunk_name) AS chunk, c.is_compressed AS compressed,
       c.range_end <= now() - INTERVAL '60 days' AS past_sixty_days
     FROM timescaledb_information.continuous_aggregates ca
     JOIN timescaledb_information.chunks c
       ON c.hypertable_schema = ca.materialization_hypertable_schema
      AND c.hypertable_name = ca.materialization_hypertable_name
     WHERE ca.view_name = $1
     ORDER BY c.range_start`,
    [view]
  );
  const result: RollupChunk[] = [];
  for (const { chunk, compressed, past_sixty_days: pastSixtyDays } of chunks.rows) {
    const rows = await pool.query<{ rows: string }>(`SELECT count(*) AS rows FROM ${chunk}`);
    result.push({ chunk, compressed, pastSixtyDays, rows: Number(rows.rows[0]?.rows) });
  }
  return result;
}

async function compressOldestRollupChunks(pool: Pool, checks: Checks): Promise<void> {
  const rollups = await pool.query<{ view: string; compression: boolean }>(
    'SELECT view_name AS view, compression_enabled AS compression FROM timescaledb_information.continuous_aggregates ORDER BY view_name'
  );
  for (const { view, compression } of rollups.rows) {
    const oldest = (await rollupChunks(pool, view)).at(0);
    if (!compression) {
      checks.record(`${view} has compression off at the merge base, so none of its chunks is compressed`, true);
    } else if (oldest) {
      try {
        await pool.query(`SELECT compress_chunk('${oldest.chunk}'::regclass, if_not_compressed => true)`);
      } catch (err) {
        checks.record(`${view} compresses its oldest chunk`, false, err instanceof Error ? err.message : String(err));
      }
    }
    const chunks = await rollupChunks(pool, view);
    if (compression) {
      checks.equal(
        `${view} holds rows in a compressed chunk before the migrations`,
        chunks.some(chunk => chunk.compressed && chunk.rows > 0),
        true
      );
    }
    checks.equal(
      `${view} holds rows in an uncompressed chunk before the migrations`,
      chunks.some(chunk => !chunk.compressed && chunk.rows > 0),
      true
    );
    checks.equal(
      `${view} holds rows in a whole chunk older than 60 days before the migrations`,
      chunks.some(chunk => chunk.pastSixtyDays && chunk.rows > 0),
      true
    );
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

async function freshDatabase(suffix: string): Promise<Pool> {
  const name = `${DB_PREFIX}_${suffix}`;
  await recreateDatabase(name);
  return createPool(name);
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
