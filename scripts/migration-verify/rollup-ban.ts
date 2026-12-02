/** Migrations 052 and 054 rebuilt rollups before the rule existed, so it starts after them. */
export const ROLLUP_RULE_STARTS_AT = 56;

const HOUR_SECONDS = 3600;

export interface AggregateCatalogRow {
  view: string;
  materialization: string;
  /** The hypertable the aggregate reads: a stats source, or another aggregate's materialization. */
  source: string;
  /** Null when the catalog holds no bucket function row for the aggregate. */
  bucketSeconds: number | null;
}

export interface GovernedRollup {
  view: string;
  materialization: string;
  source: string;
  root: string;
  /** Hierarchical tiers sort after their parents, so a refresh in this order sees the parent's rows. */
  depth: number;
  hourly: boolean;
}

/** Keyed by materialization hypertable, which a rename of the view keeps and a rebuild replaces. */
export interface RollupState {
  view: string;
  root: string;
  rows: number;
}

export interface PolicyJob {
  proc: string;
  target: string;
  scheduled: boolean;
}

/** Column names per stats table as the base revision left them, so a column a migration adds is told apart from one the seed filled. */
export type BaseColumns = ReadonlyMap<string, ReadonlySet<string>>;

export function migrationNumber(file: string): number {
  return Number.parseInt(file.slice(0, 3), 10);
}

/** Aggregates whose bucket width the catalog does not report, which would otherwise read as a minute tier and dodge the hourly rules. */
export function unreadableBuckets(rows: readonly AggregateCatalogRow[]): string[] {
  return rows.filter(row => row.bucketSeconds === null).map(row => `${row.view} has no bucket width in the catalog`);
}

/** Every continuous aggregate, traced through hierarchical aggregates down to the stats hypertable it rolls up. */
export function governedRollups(rows: readonly AggregateCatalogRow[]): GovernedRollup[] {
  const byMaterialization = new Map(rows.map(row => [row.materialization, row]));
  return rows
    .map(row => {
      let current = row;
      let depth = 0;
      for (; depth < rows.length; depth += 1) {
        const parent = byMaterialization.get(current.source);
        if (parent === undefined) break;
        current = parent;
      }
      return {
        view: row.view,
        materialization: row.materialization,
        source: row.source,
        root: current.source,
        depth,
        hourly: row.bucketSeconds !== null && row.bucketSeconds >= HOUR_SECONDS,
      };
    })
    .sort((a, b) => a.depth - b.depth || a.view.localeCompare(b.view));
}

/** True when the table existed at the base without the column: a migration added it, so no seeded row carries a value for it. */
export function addedAfterBase(base: BaseColumns | undefined, table: string, column: string): boolean {
  const columns = base?.get(table);
  return columns !== undefined && !columns.has(column);
}

function sameSlot(a: GovernedRollup, b: GovernedRollup): boolean {
  return a.root === b.root && a.depth === b.depth && a.hourly === b.hourly;
}

export function rollupProblems(
  before: ReadonlyMap<string, RollupState>,
  after: ReadonlyMap<string, RollupState>,
  governed: readonly GovernedRollup[],
  jobs: readonly PolicyJob[]
): string[] {
  const problems: string[] = [];
  for (const [materialization, was] of before) {
    // An empty rollup holds no history, so a fresh install may drop or rebuild it.
    if (was.rows === 0) continue;
    const now = after.get(materialization);
    const name = `${was.view} (rolls up ${was.root})`;
    if (now === undefined) {
      const rebuilt = governed.find(rollup => rollup.view === was.view);
      problems.push(
        rebuilt === undefined
          ? `${name} no longer exists`
          : `${name} was dropped and recreated (${materialization} became ${rebuilt.materialization})`
      );
    } else if (now.rows < was.rows) problems.push(`${name} held ${was.rows} rows before and ${now.rows} after`);
  }

  const emptyBefore = governed.filter(rollup => before.get(rollup.materialization)?.rows === 0);
  for (const added of governed.filter(rollup => !before.has(rollup.materialization))) {
    for (const empty of emptyBefore.filter(rollup => sameSlot(rollup, added))) {
      problems.push(`${added.view} was added beside ${empty.view}, which holds no rows: rebuild ${empty.view} in place instead`);
    }
  }

  const jobsFor = (rollup: GovernedRollup, proc: string): PolicyJob[] =>
    jobs.filter(job => job.proc === proc && job.target === rollup.view);
  for (const rollup of governed) {
    const name = `${rollup.view} (rolls up ${rollup.root})`;
    if (rollup.hourly && jobsFor(rollup, 'policy_retention').length > 0) problems.push(`${name} has a retention policy`);
    if (!jobsFor(rollup, 'policy_refresh_continuous_aggregate').some(job => job.scheduled)) {
      problems.push(`${name} has no scheduled refresh policy`);
    }
  }
  return problems;
}
