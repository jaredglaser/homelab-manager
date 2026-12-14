/** Migrations 052 and 054 rebuilt rollups before the rule existed, so it starts after them. */
export const ROLLUP_RULE_STARTS_AT = 56;

const HOUR_SECONDS = 3600;

export interface AggregateCatalogRow {
  view: string;
  materialization: string;
  /** The hypertable the aggregate reads: a stats source, or another aggregate's materialization. */
  source: string;
  /** Quoted. Null when the catalog holds no time dimension for the source. */
  sourceTimeColumn: string | null;
  sourceTimeType: string | null;
  /** Null when the catalog holds no bucket function row for the aggregate. */
  bucketSeconds: number | null;
}

/** The refresh window is a timestamptz, which TimescaleDB refuses for an aggregate on any other time type. */
const REFRESHABLE_TIME_TYPES = new Set(['timestamp with time zone']);

export interface GovernedRollup {
  view: string;
  materialization: string;
  source: string;
  sourceTimeColumn: string | null;
  root: string;
  /** Hierarchical tiers sort after their parents, so a refresh in this order sees the parent's rows. */
  depth: number;
  bucketSeconds: number | null;
  hourly: boolean;
  /** False when `unreadableCatalogRows` names it, so the harness does not refresh it. */
  readable: boolean;
}

/** Keyed by materialization hypertable, which a rename of the view keeps and a rebuild replaces. */
export interface RollupState {
  view: string;
  root: string;
  rows: number;
}

export const POLICY_PROCS = ['policy_retention', 'policy_refresh_continuous_aggregate'] as const;
export type PolicyProc = (typeof POLICY_PROCS)[number];

export interface PolicyJob {
  proc: PolicyProc;
  /** The materialization hypertable for an aggregate's job, so a rename of the view keeps the job matched. */
  hypertable: string;
  scheduled: boolean;
  /** `next_start` is infinity, or `next_start` or `initial_start` lies more than a day past one schedule interval from now. */
  paused: boolean;
  /** Interval, fixed schedule, max runtime, retries, retry period and each `config.<key>`: any of them can slow or stop a refresh. */
  settings: Readonly<Record<string, string>>;
}

export interface RollupSnapshot {
  states: ReadonlyMap<string, RollupState>;
  jobs: readonly PolicyJob[];
}

/** A `pg_db_role_setting` row for the current database, or a role-wide one. `role` is null for a database-wide setting, and for `ALTER ROLE ALL` when `everyDatabase` is true. */
export interface DatabaseSetting {
  role: string | null;
  /** Set by `ALTER ROLE ... SET` without `IN DATABASE`: it lives on the server, so dropping the test database leaves it behind. */
  everyDatabase: boolean;
  setconfig: readonly string[];
}

export interface RestoreModeSetting {
  role: string | null;
  everyDatabase: boolean;
  entry: string;
}

const RESTORING = 'timescaledb.restoring';

/** Every spelling PostgreSQL's boolean parser reads as true: on, 1, and any prefix of true or yes. */
function isTrueSetting(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === 'on' || v === '1' || (v.length > 0 && ('true'.startsWith(v) || 'yes'.startsWith(v)));
}

function restoringValue(entry: string): string | null {
  const at = entry.indexOf('=');
  return at > 0 && entry.slice(0, at).trim().toLowerCase() === RESTORING ? entry.slice(at + 1) : null;
}

function restoreModeSettings(settings: readonly DatabaseSetting[]): RestoreModeSetting[] {
  return settings.flatMap(({ role, everyDatabase, setconfig }) =>
    setconfig.filter(entry => isTrueSetting(restoringValue(entry) ?? '')).map(entry => ({ role, everyDatabase, entry }))
  );
}

/** A role named ALL must not share a key with `ALTER ROLE ALL`, or a leftover on one would hide a new one on the other. */
function scopeKey(setting: { role: string | null; everyDatabase: boolean }): string {
  return JSON.stringify([setting.everyDatabase, setting.role]);
}

function restoreModeScope(setting: RestoreModeSetting): string {
  if (setting.everyDatabase) return setting.role === null ? 'every role in every database' : `role ${setting.role} in every database`;
  return setting.role === null ? 'the database' : `role ${setting.role} in the database`;
}

/**
 * TimescaleDB starts no job scheduler where restore mode is on, so every rollup stops refreshing after the next restart.
 * Only a setting that turned on during the file is returned, so a role-wide row left on the server by something else is not blamed on it.
 */
export function restoreModeTurnedOn(before: readonly DatabaseSetting[], after: readonly DatabaseSetting[]): RestoreModeSetting[] {
  const was = new Set(restoreModeSettings(before).map(scopeKey));
  return restoreModeSettings(after).filter(setting => !was.has(scopeKey(setting)));
}

export function describeRestoreMode(setting: RestoreModeSetting): string {
  return `restore mode is on for ${restoreModeScope(setting)} (${setting.entry})`;
}

/**
 * The statement that puts a role-wide setting back to the value `before` held at the same scope, or clears it when there was none.
 * Null for a setting scoped to the test database, which dropping the database clears.
 */
export function restoreModeResetCommand(setting: RestoreModeSetting, before: readonly DatabaseSetting[] = []): string | null {
  if (!setting.everyDatabase) return null;
  const target = setting.role === null ? 'ALL' : `"${setting.role.replaceAll('"', '""')}"`;
  const previous = before
    .filter(row => scopeKey(row) === scopeKey(setting))
    .flatMap(row => row.setconfig.map(restoringValue))
    .find(value => value !== null);
  return previous === undefined
    ? `ALTER ROLE ${target} RESET ${RESTORING}`
    : `ALTER ROLE ${target} SET ${RESTORING} = '${previous.replaceAll("'", "''")}'`;
}

/** Column names per stats table as the base revision left them, so a column a migration adds is told apart from one the seed filled. */
export type BaseColumns = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Refuses a role-wide setting on any role: the per-file check sees only a change, so a migration setting the same one again would pass.
 * `serverValue` is the server configuration's own value (postgresql.conf or ALTER SYSTEM), null when it sets none.
 */
export function restoreModeRefusal(
  role: string,
  sessionOn: boolean,
  settings: readonly DatabaseSetting[],
  serverValue: string | null
): string | null {
  const commands = restoreModeTurnedOn([], settings)
    .map(setting => restoreModeResetCommand(setting))
    .filter(command => command !== null);
  if (!sessionOn && commands.length === 0) return null;
  const parts = [
    sessionOn
      ? `TimescaleDB restore mode is on for role ${role} before any migration ran, so no migration can be checked.`
      : 'TimescaleDB restore mode is set role-wide before any migration ran, so a migration that sets the same would pass unseen.',
  ];
  if (commands.length > 0) {
    parts.push(`A role-wide setting on this server outlives the test database: run ${commands.join('; ')}.`);
  }
  if (commands.length === 0) {
    parts.push('No role-wide setting sets it, so it comes from the server configuration (postgresql.conf or ALTER SYSTEM): turn it off there and reload the configuration.');
  } else if (serverValue !== null && isTrueSetting(serverValue)) {
    parts.push('The server configuration (postgresql.conf or ALTER SYSTEM) also turns it on: turn it off there and reload the configuration.');
  }
  parts.push('Then run again.');
  return parts.join(' ');
}

export function migrationNumber(file: string): number {
  return Number.parseInt(file.slice(0, 3), 10);
}

/** Aggregates the catalog describes only in part, which would otherwise read as a minute tier and dodge the hourly rules, or go unrefreshed. */
export function unreadableCatalogRows(rows: readonly AggregateCatalogRow[]): string[] {
  return rows.flatMap(catalogProblems);
}

function catalogProblems(row: AggregateCatalogRow): string[] {
  const timeType = row.sourceTimeType ?? 'unknown';
  return [
    ...(row.bucketSeconds === null ? [`${row.view} has no bucket width in the catalog`] : []),
    ...(row.sourceTimeColumn === null ? [`${row.view} reads ${row.source}, which has no time dimension in the catalog`] : []),
    ...(row.sourceTimeColumn !== null && !REFRESHABLE_TIME_TYPES.has(timeType)
      ? [`${row.view} reads ${row.source}, whose time column is ${timeType}, which the harness cannot refresh`]
      : []),
  ];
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
        sourceTimeColumn: row.sourceTimeColumn,
        root: current.source,
        depth,
        bucketSeconds: row.bucketSeconds,
        hourly: row.bucketSeconds !== null && row.bucketSeconds >= HOUR_SECONDS,
        readable: catalogProblems(row).length === 0,
      };
    })
    .sort((a, b) => a.depth - b.depth || a.view.localeCompare(b.view));
}

/** True when the table existed at the base without the column: a migration added it, so no seeded row carries a value for it. */
export function addedAfterBase(base: BaseColumns | undefined, table: string, column: string): boolean {
  const columns = base?.get(table);
  return columns !== undefined && !columns.has(column);
}

function refreshSettings(jobs: readonly PolicyJob[], materialization: string): Array<Readonly<Record<string, string>>> {
  return jobs.filter(job => job.proc === 'policy_refresh_continuous_aggregate' && job.hypertable === materialization).map(job => job.settings);
}

function describeSettings(settings: Readonly<Record<string, string>>): string {
  return Object.keys(settings)
    .sort()
    .map(key => `${key} ${settings[key]}`)
    .join(', ');
}

function settingChanges(was: ReadonlyArray<Readonly<Record<string, string>>>, now: ReadonlyArray<Readonly<Record<string, string>>>): string | null {
  const full = (jobs: ReadonlyArray<Readonly<Record<string, string>>>) => jobs.map(describeSettings).sort().join(' and ');
  if (full(was) === full(now)) return null;
  if (was.length !== 1 || now.length !== 1) return `was ${full(was)}, now ${full(now)}`;
  const [before] = was;
  const [after] = now;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter(key => before[key] !== after[key])
    .map(key => `${key} was ${before[key] ?? 'unset'}, now ${after[key] ?? 'unset'}`)
    .join('; ');
}

export function rollupProblems(before: RollupSnapshot, after: RollupSnapshot, governed: readonly GovernedRollup[]): string[] {
  const problems: string[] = [];
  for (const [materialization, was] of before.states) {
    const now = after.states.get(materialization);
    const name = `${was.view} (rolls up ${was.root})`;
    if (now !== undefined) {
      const was = refreshSettings(before.jobs, materialization);
      const isNow = refreshSettings(after.jobs, materialization);
      const changes = was.length > 0 && isNow.length > 0 ? settingChanges(was, isNow) : null;
      if (changes !== null) problems.push(`${name} changed its refresh policy: ${changes}`);
    }
    // An empty rollup holds no history, so a fresh install may drop or rebuild it.
    if (was.rows === 0) continue;
    if (now === undefined) {
      const rebuilt = governed.find(rollup => rollup.view === was.view);
      problems.push(
        rebuilt === undefined
          ? `${name} no longer exists`
          : `${name} was dropped and recreated (${materialization} became ${rebuilt.materialization})`
      );
    } else if (now.rows < was.rows) problems.push(`${name} held ${was.rows} rows before and ${now.rows} after`);
  }

  for (const rollup of governed) {
    const name = `${rollup.view} (rolls up ${rollup.root})`;
    const jobsFor = (proc: PolicyProc): PolicyJob[] => after.jobs.filter(job => job.proc === proc && job.hypertable === rollup.materialization);
    if (rollup.hourly && jobsFor('policy_retention').length > 0) problems.push(`${name} has a retention policy`);
    const refresh = jobsFor('policy_refresh_continuous_aggregate');
    if (refresh.length === 0) problems.push(`${name} has no refresh policy`);
    if (refresh.some(job => !job.scheduled)) problems.push(`${name} has an unscheduled refresh policy`);
    if (refresh.some(job => job.paused)) problems.push(`${name} has its refresh policy paused or its next run put off`);
  }
  return problems;
}

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-\uFFFF]/;
const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;

/**
 * A comment becomes one space, so it cannot split `DROP MATERIALIZED VIEW`. A quoted run is copied whole,
 * so `--` inside a string, a quoted name or a dollar-quoted body is not a comment.
 */
function withoutComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    const before = i > 0 ? sql[i - 1] : '';
    if (two === '--') {
      const end = sql.slice(i).search(/[\r\n]/);
      i = end === -1 ? sql.length : i + end;
      out += ' ';
    } else if (two === '/*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        const pair = sql.slice(i, i + 2);
        if (pair === '/*') {
          depth += 1;
          i += 2;
        } else if (pair === '*/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += ' ';
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i];
      const escapes = quote === "'" && /^[eE]$/.test(before) && !IDENTIFIER_CHAR.test(sql[i - 2] ?? '');
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === '\\') j += 2;
        else if (sql[j] !== quote) j += 1;
        else if (sql[j + 1] === quote) j += 2;
        else break;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (sql[i] === '$' && !IDENTIFIER_CHAR.test(before) && matchesAt(DOLLAR_QUOTE, sql, i)) {
      const tag = sql.slice(i, DOLLAR_QUOTE.lastIndex);
      const close = sql.indexOf(tag, DOLLAR_QUOTE.lastIndex);
      const end = close === -1 ? sql.length : close + tag.length;
      out += sql.slice(i, end);
      i = end;
    } else {
      out += sql[i];
      i += 1;
    }
  }
  return out;
}

function matchesAt(pattern: RegExp, text: string, at: number): boolean {
  pattern.lastIndex = at;
  return pattern.test(text);
}

const DROP_MATERIALIZED_VIEW = /\bDROP\s+MATERIALIZED\s+VIEW\b(?:\s+IF\s+EXISTS\b)?/gi;
const IDENTIFIER = /\s*(?:[uU]&"((?:[^"]|"")*)"|"((?:[^"]|"")*)"|([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*))/y;
const COMMA = /\s*,/y;
const DOT = /\s*\./y;

/** The default `\\`, `\XXXX` and `\+XXXXXX` escapes of a `U&"..."` name, read left to right. An `UESCAPE` clause is not read. Null when an escape is out of range, which PostgreSQL rejects. */
function unescapeUnicode(name: string): string | null {
  const outOfRange: string[] = [];
  const decoded = name.replaceAll(/\\(?:(\\)|\+([0-9a-fA-F]{6})|([0-9a-fA-F]{4}))/g, (all, _backslash: string | undefined, long: string | undefined, short: string | undefined) => {
    if (long === undefined && short === undefined) return '\\';
    const code = Number.parseInt(long ?? short ?? '0', 16);
    if (code > 0x10ffff) {
      outOfRange.push(all);
      return '';
    }
    return String.fromCodePoint(code);
  });
  return outOfRange.length === 0 ? decoded : null;
}

/** PostgreSQL folds an unquoted identifier to lower case and keeps a quoted one as written. */
function readIdentifier(sql: string, at: number): { name: string; end: number } | null {
  IDENTIFIER.lastIndex = at;
  const match = IDENTIFIER.exec(sql);
  if (!match) return null;
  const unquote = (name: string) => name.replaceAll('""', '"');
  const name = match[3] ? match[3].toLowerCase() : match[1] ? (unescapeUnicode(unquote(match[1])) ?? '') : unquote(match[2]);
  return { name, end: IDENTIFIER.lastIndex };
}

/**
 * The `candidates` that a `DROP MATERIALIZED VIEW` in `sql` names, unqualified or in `public`.
 * A name inside a string literal still counts: a dynamic `EXECUTE 'DROP ...'` is a real drop, and a
 * false positive only runs a scenario that would otherwise be skipped.
 */
export function droppedViews(sql: string, candidates: ReadonlySet<string>): string[] {
  const text = withoutComments(sql);
  const dropped = new Set<string>();
  for (const drop of text.matchAll(DROP_MATERIALIZED_VIEW)) {
    let at = drop.index + drop[0].length;
    for (;;) {
      const parts: string[] = [];
      let part = readIdentifier(text, at);
      while (part) {
        parts.push(part.name);
        at = part.end;
        DOT.lastIndex = at;
        if (!DOT.test(text)) break;
        part = readIdentifier(text, DOT.lastIndex);
      }
      const unqualified = parts.length === 1 || (parts.length === 2 && parts[0] === 'public');
      const name = parts.at(-1);
      if (unqualified && name !== undefined && candidates.has(name)) dropped.add(name);
      COMMA.lastIndex = at;
      if (!parts.length || !COMMA.test(text)) break;
      at = COMMA.lastIndex;
    }
  }
  return [...dropped].sort((a, b) => a.localeCompare(b));
}
