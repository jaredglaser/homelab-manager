import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { Checks } from './checks';

/** Migrations 052 and 054 rebuilt rollups before the rule existed, so it starts after them. */
export const ROLLUP_RULE_STARTS_AT = 56;

const ROLLUP_VIEW = /^(?:docker|zfs|proxmox)_stats_(?:1m|1h)$/;

export type RollupSnapshot = ReadonlyMap<string, string>;

export function migrationNumber(file: string): number {
  return Number.parseInt(file.slice(0, 3), 10);
}

/**
 * Applies the head's migrations below the rule's start through the head's own runner, copied beside a
 * migrations directory holding only those files, so a pre-rule rebuild in the same range is not blamed
 * on a numbered 056 or later.
 */
export async function applyBeforeRule(
  root: string,
  headFiles: readonly string[],
  db: DatabaseClient
): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'migration-verify-'));
  try {
    mkdirSync(join(scratch, 'src', 'lib', 'database'), { recursive: true });
    mkdirSync(join(scratch, 'migrations'));
    const runner = join(scratch, 'src', 'lib', 'database', 'migrate.ts');
    copyFileSync(join(root, 'src', 'lib', 'database', 'migrate.ts'), runner);
    for (const file of headFiles.filter(name => migrationNumber(name) < ROLLUP_RULE_STARTS_AT)) {
      copyFileSync(join(root, 'migrations', file), join(scratch, 'migrations', file));
    }
    const loaded = (await import(pathToFileURL(runner).href)) as { runMigrations: (db: DatabaseClient) => Promise<void> };
    await loaded.runMigrations(db);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Each rollup mapped to its materialization hypertable: a drop and recreate under the same name gets a new one. */
export async function captureRollups(pool: Pool): Promise<RollupSnapshot> {
  const rows = await pool.query<{ view_name: string; materialization: string }>(
    `SELECT view_name,
            format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name) AS materialization
     FROM timescaledb_information.continuous_aggregates`
  );
  return new Map(
    rows.rows.filter(row => ROLLUP_VIEW.test(row.view_name)).map(row => [row.view_name, row.materialization])
  );
}

/** Statements that remove a rollup or its rows and name it or its materialization. Dynamic SQL that builds the name is the catalog check's job. */
export function findRollupStatements(file: string, sql: string, before: RollupSnapshot): string[] {
  const names = [...before.keys(), ...Array.from(before.values(), name => name.replace(/^.*\./, ''))];
  const named = new RegExp(`(?<![\\w])(?:${names.join('|')})(?![\\w])`);
  const withoutComments = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  return withoutComments
    .split(';')
    .map(statement => statement.replace(/\s+/g, ' ').trim())
    .filter(
      statement =>
        named.test(statement) &&
        /\b(?:DROP\s+MATERIALIZED\s+VIEW|drop_chunks|DELETE\s+FROM|TRUNCATE)\b/i.test(statement)
    )
    .map(statement => `${file} runs "${statement.slice(0, 100)}"`);
}

/** True when every rollup survived, so the caller can stop before later assertions query a view that is gone. */
export async function assertRollupRule(
  pool: Pool,
  checks: Checks,
  before: RollupSnapshot,
  added: readonly string[],
  migrationsRoot: string
): Promise<boolean> {
  const governed = added.filter(file => migrationNumber(file) >= ROLLUP_RULE_STARTS_AT);
  if (governed.length === 0) return true;

  const after = await captureRollups(pool);
  const problems: string[] = [];
  for (const [view, materialization] of before) {
    const now = after.get(view);
    if (now === undefined) problems.push(`${view} no longer exists`);
    else if (now !== materialization) problems.push(`${view} was dropped and recreated (${materialization} became ${now})`);
  }

  const retained = await pool.query<{ target: string; config: unknown }>(
    `SELECT COALESCE(ca.view_name, j.hypertable_name) AS target, j.config
     FROM timescaledb_information.jobs j
     LEFT JOIN timescaledb_information.continuous_aggregates ca
       ON ca.materialization_hypertable_schema = j.hypertable_schema
      AND ca.materialization_hypertable_name = j.hypertable_name
     WHERE j.proc_name = 'policy_retention' AND COALESCE(ca.view_name, j.hypertable_name) LIKE '%\\_1h'`
  );
  for (const row of retained.rows) {
    problems.push(`${row.target} has a retention policy ${JSON.stringify(row.config)}`);
  }

  for (const file of governed) {
    problems.push(...findRollupStatements(file, readFileSync(join(migrationsRoot, 'migrations', file), 'utf-8'), before));
  }

  checks.record(
    `migrations ${ROLLUP_RULE_STARTS_AT} and later leave every stats rollup and its rows alone`,
    problems.length === 0,
    problems.join('; ')
  );
  return problems.length === 0;
}
