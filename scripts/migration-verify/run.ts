#!/usr/bin/env bun
/**
 * Runs migrations/ against a real TimescaleDB and asserts the result.
 *
 * Scenarios:
 *   fresh       apply every migration to an empty database, assert the schema
 *   upgrade     apply the merge-base migrations, seed data, apply the rest with the job
 *               scheduler stopped, refresh the rollups and run every policy job itself, assert
 *               nothing was lost and the aggregation rules and retention still hold
 *   idempotent  apply the full set twice, assert the second run applies nothing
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
  captureRowCounts,
} from './assertions';
import { Checks } from './checks';
import { LEGACY_RESTART_DEPLOY, NULL_INVARIANT_ROWS } from './fixture';
import { createPool, recreateDatabase, waitForDatabase } from './db';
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
    default:
      throw new Error(`Unknown scenario "${scenario ?? ''}". Use fresh, upgrade or idempotent.`);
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
    if (before[NULL_INVARIANT_ROWS.countLabel] !== undefined) {
      await assertNullInvariantRepair(pool, checks);
    }
    await assertIdleContainerIdentity(pool, checks);

    // Seeded only now: the base schema has no rate columns. After the row-count snapshot, so the
    // preserved-row checks compare like with like.
    await seedProxmoxRates(pool);

    await refreshRollups(pool);

    // Registry and column coverage first: they name the views every later assertion queries by
    // interpolation, so a missing or renamed one reports as a failed check instead of a throw.
    await assertAggregateRegistry(pool, checks);
    await assertTierColumnCoverage(pool, checks);
    await assertRollupsMaterialized(pool, checks);
    await assertWeightedRollup(pool, checks);
    await assertCumulativeCounters(pool, checks);
    await assertNullMetricDilution(pool, checks);
    await assertAggregateTierValues(pool, checks);
    await assertHourlyAverageViews(pool, checks);
    await assertRateRollupMatchesRaw(pool, checks);
    await assertProxmoxStateNotify(pool, checks);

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
    // A base predating 042 seeds no image_update_checks rows, so there is no
    // expansion to assert. Every later base seeds rows the assertion reads.
    if (baseFiles.includes('042_image_update_checks.sql')) {
      await assertImageUpdateCheckExpansion(pool, checks);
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

/** The refresh policies only reach 6 hours and 3 days back, so the seeded history is rolled up here. */
async function refreshRollups(pool: Pool): Promise<void> {
  for (const source of ['docker_stats', 'zfs_stats', 'proxmox_stats']) {
    for (const [view, from] of [[`${source}_1m`, source], [`${source}_1h`, `${source}_1m`]]) {
      const start = await pool.query<{ start: Date | null }>(`SELECT min(time) AS start FROM ${from}`);
      const startAt = start.rows[0]?.start;
      if (!startAt) continue;
      // A bind parameter would send the CALL over the extended protocol, inside a transaction block.
      await pool.query(`CALL refresh_continuous_aggregate('${view}', '${startAt.toISOString()}'::timestamptz, now())`);
    }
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
