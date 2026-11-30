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

export interface RollupState {
  materialization: string;
  root: string;
  rows: number;
}

export interface PolicyJob {
  proc: string;
  target: string;
  scheduled: boolean;
}

/** Column names per view as the base revision left them, so a column a migration adds is told apart from one the seed filled. */
export type TierColumns = ReadonlyMap<string, ReadonlySet<string>>;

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

/** True when the view existed at the base without the column: a migration added it, so no seeded row carries a value for it. */
export function addedAfterBase(base: TierColumns | undefined, view: string, column: string): boolean {
  const columns = base?.get(view);
  return columns !== undefined && !columns.has(column);
}

/** Rollups over the same stats table and of the same width that refresh on a schedule: what a frozen rollup hands its job to. */
export function refreshingSuccessors(governed: readonly GovernedRollup[], jobs: readonly PolicyJob[], view: string): GovernedRollup[] {
  const frozen = governed.find(rollup => rollup.view === view);
  if (frozen === undefined) return [];
  return governed.filter(
    rollup =>
      rollup.view !== view &&
      rollup.root === frozen.root &&
      rollup.hourly === frozen.hourly &&
      jobs.some(job => job.proc === 'policy_refresh_continuous_aggregate' && job.target === rollup.view && job.scheduled)
  );
}

export function rollupProblems(
  before: ReadonlyMap<string, RollupState>,
  after: ReadonlyMap<string, RollupState>,
  governed: readonly GovernedRollup[],
  jobs: readonly PolicyJob[]
): string[] {
  const problems: string[] = [];
  for (const [view, was] of before) {
    const now = after.get(view);
    const name = `${view} (rolls up ${was.root})`;
    if (now === undefined) problems.push(`${name} no longer exists`);
    else if (now.materialization !== was.materialization) {
      problems.push(`${name} was dropped and recreated (${was.materialization} became ${now.materialization})`);
    } else if (now.rows < was.rows) problems.push(`${name} held ${was.rows} rows before and ${now.rows} after`);
  }

  const jobsFor = (rollup: GovernedRollup, proc: string): PolicyJob[] =>
    jobs.filter(job => job.proc === proc && job.target === rollup.view);
  const refreshes = (rollup: GovernedRollup): boolean =>
    jobsFor(rollup, 'policy_refresh_continuous_aggregate').some(job => job.scheduled);
  const successors = governed.filter(rollup => !before.has(rollup.view) && refreshes(rollup));
  for (const rollup of governed) {
    const name = `${rollup.view} (rolls up ${rollup.root})`;
    if (rollup.hourly && jobsFor(rollup, 'policy_retention').length > 0) problems.push(`${name} has a retention policy`);
    if (refreshes(rollup)) continue;
    if (!before.has(rollup.view)) problems.push(`${name} has no scheduled refresh policy`);
    else if (!successors.some(successor => successor.root === rollup.root)) {
      problems.push(`${name} stopped its refresh policy without adding a successor over ${rollup.root}`);
    }
  }
  return problems;
}
