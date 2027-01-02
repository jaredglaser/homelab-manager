import type { Pool } from 'pg';
import type { DeployAction, DeployChangeOutcome, DeployPostSuccess, DeployRecord, DeployRequest, DeployStatus, DeployTrigger } from '@/lib/deploy/types';
import { DEPLOY_ACTION_VALUES, DEPLOY_POST_SUCCESS_VALUES, DEPLOY_STATUS_VALUES, DEPLOY_TRIGGER_VALUES } from '@/lib/deploy/types';
import { computeHash } from '@/lib/deploy/change-detection';
import { parseNullableRowEnum, parseRowEnum, readRowEnum } from '@/lib/database/repositories/row-enum';
import { failedDeployReason, truncateDeployMessage } from '@/lib/stacks/deploy-outcome-toast';

export interface QueuedDeploy {
  request: DeployRequest;
  /** Its entry in the history. */
  deployId: number | null;
}

/** A git push that waits in `deploy_queue`. */
export type WaitingStack = Pick<DeployRequest, 'stack' | 'host' | 'autoApproved'>;

export interface StuckDeployRow {
  id: number;
  stack: string;
  host: string;
  action: DeployAction;
  trigger: DeployTrigger;
}

export interface PostSuccessDeployRow {
  id: number;
  stack: string;
  host: string;
  deployedSince: boolean;
}

export interface InsertDeployParams {
  stack: string;
  host: string;
  commitSha: string;
  composeHash: string;
  envHash: string;
  status: DeployStatus;
  trigger: DeployTrigger;
  action: DeployAction;
  forceRecreate?: boolean;
  postSuccess?: DeployPostSuccess | null;
}

interface DeployRow {
  id: number;
  stack: string;
  host: string;
  commit_sha: string;
  compose_hash: string;
  env_hash: string;
  status: string;
  trigger: string;
  action: string;
  force_recreate: boolean;
  logs: string | null;
  created_at: Date;
  /** Absent from the DISTINCT ON projection in getLatestDeployPerStack. */
  started_at?: Date | null;
  post_success: string | null;
  /** Absent from the DISTINCT ON projection in getLatestDeployPerStack. */
  rollback_to?: string | null;
}

interface DeployIdRow {
  id: number;
}

interface EnvHashRow {
  env_hash: string;
}

interface DeployCountRow {
  count: string;
}

interface DeployQueueRow {
  request: DeployRequest;
  deploy_id: number | null;
}

interface WaitingStackRow {
  request: DeployRequest;
}

interface StuckDeployQueryRow {
  id: number;
  stack: string;
  host: string;
  action: string;
  trigger: string;
}

interface PostSuccessDeployQueryRow {
  id: number;
  stack: string;
  host: string;
  deployed_since: boolean;
}

const DEPLOY_COLUMNS = 'stack, host, commit_sha, compose_hash, env_hash, status, trigger, action, force_recreate, post_success, started_at';
const DEPLOY_VALUES = `$1, $2, $3, $4, $5, $6::text, $7, $8, $9::boolean, $10, CASE WHEN $6::text = 'in_progress' THEN NOW() END`;

function deployValues(params: InsertDeployParams): unknown[] {
  return [
    params.stack,
    params.host,
    params.commitSha,
    params.composeHash,
    params.envHash,
    params.status,
    params.trigger,
    params.action,
    params.forceRecreate ?? false,
    params.postSuccess ?? null,
  ];
}

/** The partial unique index idx_deploy_one_active_per_stack_host refuses a second active deploy, and with it the whole statement. */
async function insertUnlessActive(insert: () => Promise<{ rows: DeployIdRow[] }>): Promise<number[] | null> {
  try {
    return (await insert()).rows.map((row) => row.id);
  } catch (err: unknown) {
    if (isActiveDeployConflict(err)) return null;
    throw err;
  }
}

export class DeployRecordMissingError extends Error {}

export class DeployRepository {
  constructor(private readonly pool: Pool) {}

  async insertDeploy(params: InsertDeployParams): Promise<number> {
    const result = await this.pool.query<DeployIdRow>(
      `INSERT INTO deploy_history (${DEPLOY_COLUMNS})
       VALUES (${DEPLOY_VALUES})
       RETURNING id`,
      deployValues(params)
    );
    return result.rows[0].id;
  }

  /**
   * Records a deploy and drops the git push that waits for the same stack, because this deploy is newer.
   * Returns null, and drops nothing, if the stack already has a pending or running deploy.
   *
   * Every statement that changes both tables has to take the row in `deploy_queue` first. Otherwise a Deploy and a
   * Cancel at the same moment can each wait for the other, and PostgreSQL ends one of them with an error.
   */
  async insertDeployIfNoActive(params: InsertDeployParams): Promise<number | null> {
    const ids = await insertUnlessActive(() => this.pool.query<DeployIdRow>(
      `WITH waiting AS (
         DELETE FROM deploy_queue WHERE stack = $1 AND host = $2 RETURNING stack
       ), marker AS (
         DELETE FROM deploy_history USING waiting
         WHERE deploy_history.stack = $1 AND deploy_history.host = $2 AND status = 'queued'
       )
       INSERT INTO deploy_history (${DEPLOY_COLUMNS})
       VALUES (${DEPLOY_VALUES})
       RETURNING id`,
      deployValues(params)
    ));
    return ids?.at(0) ?? null;
  }

  /**
   * Takes a waiting push out of the queue and records its deploy, in one statement, so that a crash cannot lose it in
   * between. It keeps waiting when the stack has a pending or running deploy. It is gone when a newer push or deploy replaced it.
   */
  async startQueuedDeploy(params: InsertDeployParams): Promise<number | 'blocked' | 'gone'> {
    const ids = await insertUnlessActive(() => this.pool.query<DeployIdRow>(
      `WITH waiting AS (
         DELETE FROM deploy_queue WHERE stack = $1 AND host = $2 AND request->>'commitSha' = $3 RETURNING stack
       ), marker AS (
         DELETE FROM deploy_history USING waiting
         WHERE deploy_history.stack = $1 AND deploy_history.host = $2 AND status = 'queued'
       )
       INSERT INTO deploy_history (${DEPLOY_COLUMNS})
       SELECT ${DEPLOY_VALUES} FROM waiting
       RETURNING id`,
      deployValues(params)
    ));
    if (!ids) return 'blocked';
    return ids.at(0) ?? 'gone';
  }

  async getById(id: number): Promise<DeployRecord | null> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) return null;
    return toDeployRecord(result.rows[0]);
  }

  async updateStatus(id: number, status: DeployStatus, logs?: string): Promise<void> {
    const result = await this.pool.query(
      `UPDATE deploy_history
       SET status = $2,
           logs = $3,
           started_at = CASE
             WHEN $2 = 'in_progress' AND started_at IS NULL THEN NOW()
             ELSE started_at
           END
       WHERE id = $1`,
      [id, status, logs ?? null]
    );
    if (result.rowCount === 0) {
      throw new DeployRecordMissingError(`Deploy record ${id} not found when updating status to "${status}"`);
    }
  }

  /** Until here the row has the commit of the version to roll back to. */
  async recordRollbackCommit(id: number, commitSha: string): Promise<void> {
    await this.pool.query('UPDATE deploy_history SET rollback_to = commit_sha, commit_sha = $2 WHERE id = $1', [id, commitSha]);
  }

  /**
   * Atomically claim a pending deploy by transitioning it to 'in_progress'.
   * The WHERE clause guards against concurrent approvals: only one caller will
   * see rowCount > 0. Returns true if this caller won the race, false if the
   * deploy was already claimed (or no longer exists).
   */
  async claimPending(id: number): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE deploy_history SET status = 'in_progress', started_at = NOW() WHERE id = $1 AND status = 'pending'`,
      [id]
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Atomically reject a pending deploy by transitioning it to 'failed' with the
   * supplied log message. The WHERE clause guards against rejecting an already
   * claimed (in-progress) deploy. Returns true if this caller won the race.
   */
  async rejectPending(id: number, logs: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE deploy_history SET status = 'failed', logs = $2 WHERE id = $1 AND status = 'pending'`,
      [id, logs]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getLatestSuccessful(stack: string, host: string): Promise<DeployRecord | null> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history
       WHERE stack = $1 AND host = $2 AND status = 'succeeded'
       ORDER BY created_at DESC
       LIMIT 1`,
      [stack, host]
    );
    if (result.rows.length === 0) return null;
    return toDeployRecord(result.rows[0]);
  }

  /** The newest deploy that an agent was asked to run, whatever became of it. What the host has comes from this one. */
  async getLatestRun(stack: string, host: string): Promise<DeployRecord | null> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history
       WHERE stack = $1 AND host = $2 AND (started_at IS NOT NULL OR status = 'succeeded')
       ORDER BY created_at DESC
       LIMIT 1`,
      [stack, host]
    );
    if (result.rows.length === 0) return null;
    return toDeployRecord(result.rows[0]);
  }

  async hasActiveDeployForStack(stack: string, host: string): Promise<boolean> {
    const result = await this.pool.query<DeployCountRow>(
      `SELECT COUNT(*) as count FROM deploy_history
       WHERE stack = $1 AND host = $2 AND status IN ('pending', 'in_progress')`,
      [stack, host]
    );
    return Number(result.rows[0].count) > 0;
  }

  async getActiveDeploy(stack: string, host: string): Promise<DeployRecord | null> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history
       WHERE stack = $1 AND host = $2 AND status IN ('pending', 'in_progress')
       ORDER BY created_at DESC
       LIMIT 1`,
      [stack, host]
    );
    if (result.rows.length === 0) return null;
    return toDeployRecord(result.rows[0]);
  }

  /** The env can change between the insert and the send, because an approved deploy reads the secrets again. */
  async recordSentEnv(id: number, envHash: string): Promise<void> {
    await this.pool.query('UPDATE deploy_history SET env_hash = $2 WHERE id = $1', [id, envHash]);
  }

  /** Hashes of every `.env` sent for the stack and host, failed deploys included, because a deploy can fail after the agent wrote the file. */
  async getSentEnvHashes(stack: string, host: string): Promise<string[]> {
    // No file is written for an empty env, so an empty .env on the host is not the app's.
    const result = await this.pool.query<EnvHashRow>(
      `SELECT DISTINCT env_hash FROM deploy_history
       WHERE stack = $1 AND host = $2 AND env_hash NOT IN ('', $3)`,
      [stack, host, computeHash('')]
    );
    return result.rows.map((row) => row.env_hash);
  }

  async getDeployHistory(stack: string, host: string, limit: number): Promise<DeployRecord[]> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history
       WHERE stack = $1 AND host = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [stack, host, limit]
    );
    return result.rows.map(toDeployRecord);
  }

  async deduplicatePending(stack: string, host: string, keepId: number): Promise<void> {
    await this.pool.query(
      `DELETE FROM deploy_history
       WHERE stack = $1 AND host = $2 AND status = $3 AND id != $4`,
      [stack, host, 'pending', keepId]
    );
  }

  /**
   * Puts a git push in the queue, with its `queued` entry in the history. It replaces an older push of the same stack
   * that still waits. Returns false when the host is not managed.
   */
  async enqueueDeploy(request: DeployRequest): Promise<boolean> {
    const result = await this.pool.query<DeployIdRow>(
      `WITH waiting AS (
         INSERT INTO deploy_queue (stack, host, request)
         SELECT $1, name, $3 FROM managed_hosts WHERE name = $2
         ON CONFLICT (stack, host) DO UPDATE
           SET request = EXCLUDED.request, queued_at = NOW(), host_may_be_busy = FALSE
         RETURNING stack, host
       ), replaced AS (
         DELETE FROM deploy_history WHERE stack = $1 AND host = $2 AND status = 'queued'
       )
       INSERT INTO deploy_history (stack, host, commit_sha, compose_hash, env_hash, status, trigger, action)
       SELECT stack, host, $4, '', '', 'queued', $5, $6 FROM waiting
       RETURNING id`,
      [request.stack, request.host, JSON.stringify(request), request.commitSha, request.trigger, request.action]
    );
    return result.rows.length > 0;
  }

  async getQueuedDeploy(stack: string, host: string): Promise<QueuedDeploy | null> {
    const result = await this.pool.query<DeployQueueRow>(
      `SELECT request, (
         SELECT max(id) FROM deploy_history marker
         WHERE marker.stack = waiting.stack AND marker.host = waiting.host AND marker.status = 'queued'
       ) AS deploy_id
       FROM deploy_queue waiting
       WHERE stack = $1 AND host = $2`,
      [stack, host]
    );
    const row = result.rows.at(0);
    return row ? { request: row.request, deployId: row.deploy_id } : null;
  }

  /** Every waiting push that can start after a restart, the oldest first. */
  async getWaitingStacks(): Promise<WaitingStack[]> {
    const result = await this.pool.query<WaitingStackRow>(
      'SELECT request FROM deploy_queue WHERE NOT host_may_be_busy ORDER BY queued_at, stack'
    );
    return result.rows.map(({ request: { stack, host, autoApproved } }) => ({ stack, host, autoApproved }));
  }

  /** Does nothing when a newer push has replaced this one. */
  async dropQueuedDeploy({ stack, host, commitSha }: DeployRequest): Promise<void> {
    await this.pool.query(
      `WITH dropped AS (
         DELETE FROM deploy_queue WHERE stack = $1 AND host = $2 AND request->>'commitSha' = $3 RETURNING stack, host
       )
       DELETE FROM deploy_history USING dropped
       WHERE deploy_history.stack = dropped.stack AND deploy_history.host = dropped.host AND status = 'queued'`,
      [stack, host, commitSha]
    );
  }

  /** One statement, because the push can start at any moment. Returns false when it no longer waits. */
  async cancelQueuedDeploy(id: number): Promise<boolean> {
    const result = await this.pool.query(
      `WITH dropped AS (
         DELETE FROM deploy_queue waiting
         USING deploy_history marker
         WHERE marker.id = $1 AND marker.status = 'queued'
           AND waiting.stack = marker.stack AND waiting.host = marker.host
           AND waiting.request->>'commitSha' = marker.commit_sha
         RETURNING marker.id
       )
       UPDATE deploy_history SET status = 'cancelled'
       FROM dropped
       WHERE deploy_history.id = dropped.id`,
      [id]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getPendingDeploys(): Promise<DeployRecord[]> {
    const result = await this.pool.query<DeployRow>(
      `SELECT * FROM deploy_history
       WHERE status = 'pending'
       ORDER BY created_at ASC`
    );
    return result.rows.map(toDeployRecord);
  }

  /**
   * Return the single most-recent deploy record per (stack, host) pair.
   * Uses DISTINCT ON (stack, host) ordered by created_at DESC for an efficient single-pass query.
   */
  async getLatestDeployPerStack(): Promise<DeployRecord[]> {
    const { rows } = await this.pool.query<DeployRow>(
      `SELECT DISTINCT ON (stack, host) id, stack, host, commit_sha, compose_hash, env_hash, status, trigger, action, force_recreate, logs, created_at, post_success
       FROM deploy_history
       ORDER BY stack, host, created_at DESC`
    );
    return rows.map(toDeployRecord);
  }

  /**
   * Find deploys that reached a terminal-success state with the given
   * `post_success` value. Used by startup recovery to sweep up orphaned
   * post-success hooks (e.g. manifest removals that never ran because the
   * process crashed between status update and hook execution). Caller is
   * responsible for filtering by current manifest contents.
   */
  async findSucceededPostSuccessDeploys(
    kind: DeployPostSuccess,
  ): Promise<PostSuccessDeployRow[]> {
    const result = await this.pool.query<PostSuccessDeployQueryRow>(
      `SELECT id, stack, host, EXISTS (
         SELECT 1 FROM deploy_history later
         WHERE later.stack = removal.stack AND later.id > removal.id
           AND later.status = 'succeeded' AND later.action <> 'teardown'
       ) AS deployed_since
       FROM deploy_history removal
       WHERE status IN ('succeeded', 'no_change')
         AND post_success = $1
       ORDER BY created_at DESC`,
      [kind],
    );
    return result.rows.map((row) => ({
      id: row.id,
      stack: row.stack,
      host: row.host,
      deployedSince: row.deployed_since,
    }));
  }

  /** Without this, the next start would remove a stack that was created again under the same name. */
  async clearPostSuccess(id: number): Promise<void> {
    await this.pool.query('UPDATE deploy_history SET post_success = NULL WHERE id = $1', [id]);
  }

  async notifyStackChange(stack: string, host: string, outcome?: DeployChangeOutcome): Promise<void> {
    const summarize = (message: string) => (outcome?.status === 'failed' ? failedDeployReason(message, host) : truncateDeployMessage(message));
    const payload = JSON.stringify({
      type: 'deploy_changed',
      stack,
      host,
      ...(outcome ? {
        outcome: {
          deployId: outcome.deployId,
          status: outcome.status,
          action: outcome.action,
          trigger: outcome.trigger,
          ...(outcome.message ? { message: summarize(outcome.message) } : {}),
        },
      } : {}),
    });
    await this.pool.query("SELECT pg_notify('deploy_change', $1)", [payload]);
  }

  /**
   * Fails the deploys that the previous web server process left unfinished, overwriting `logs` with `logMessage`.
   * Safe only with one web server on the database, because another one's deploys look the same. The age is measured
   * with the uptime of this process, so that a deploy it started itself is kept and only the database's clock counts.
   *
   * The host can still be working on such a deploy. A push that waits for the same stack is marked, so that it does not
   * start beside it, also not after another restart.
   */
  async recoverStuckDeploys(logMessage: string, uptimeSeconds: number): Promise<StuckDeployRow[]> {
    // A git push that waits for approval must survive a restart. Any other pending deploy would block its stack for good.
    // A start in the future is from before a power cut, on a machine whose clock came back wrong, like a Raspberry Pi
    // without a battery. Without that condition, the deploy would stay in progress and block its stack.
    const result = await this.pool.query<StuckDeployQueryRow>(
      `WITH stuck AS (
         SELECT id, stack, host FROM deploy_history
         WHERE (status = 'in_progress' OR (status = 'pending' AND trigger <> 'git_push'))
           AND (COALESCE(started_at, created_at) < NOW() - make_interval(secs => $2)
             OR COALESCE(started_at, created_at) > NOW())
       ), waiting AS (
         UPDATE deploy_queue SET host_may_be_busy = TRUE
         FROM stuck WHERE deploy_queue.stack = stuck.stack AND deploy_queue.host = stuck.host
       )
       UPDATE deploy_history SET status = 'failed', logs = $1
       FROM stuck WHERE deploy_history.id = stuck.id
       RETURNING deploy_history.id, deploy_history.stack, deploy_history.host, action, trigger`,
      [logMessage, uptimeSeconds],
    );
    return result.rows.flatMap(toStuckDeployRow);
  }
}

/** Runs after the UPDATE has committed, so a row it cannot read is logged and left out rather than losing the other rows' notifications. Every dropped row is logged, since this is a recovery path. */
function toStuckDeployRow(row: StuckDeployQueryRow): StuckDeployRow[] {
  const action = readRowEnum(row.action, DEPLOY_ACTION_VALUES);
  const trigger = readRowEnum(row.trigger, DEPLOY_TRIGGER_VALUES);
  if (action === null || trigger === null) {
    const [column, value] = action === null ? ['action', row.action] : ['trigger', row.trigger];
    console.error(`[repositories] Left stuck deploy ${row.id} out of the recovery result, unrecognized deploy_history.${column} value ${JSON.stringify(value)}`);
    return [];
  }
  return [{ id: row.id, stack: row.stack, host: row.host, action, trigger }];
}

/**
 * True when the database answered and refused the values themselves, so that the same statement always fails again. Any
 * other error can pass, such as a lost connection or a table that the worker has not migrated yet. 22 is a value that
 * the column type cannot hold, 23 a broken constraint and 54 a value that is too large.
 */
export function isRefusedByDatabase(err: unknown): boolean {
  return err instanceof Error && 'code' in err && /^(22|23|54)\w{3}$/.test(String(err.code));
}

/** Check for the specific active-deploy unique constraint violation. */
function isActiveDeployConflict(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const pg = err as Record<string, unknown>;
  return pg.code === '23505' && pg.constraint === 'idx_deploy_one_active_per_stack_host';
}

function toDeployRecord(row: DeployRow): DeployRecord {
  return {
    id: row.id,
    stack: row.stack,
    host: row.host,
    commitSha: row.commit_sha,
    composeHash: row.compose_hash,
    envHash: row.env_hash,
    status: parseRowEnum('deploy_history.status', row.status, DEPLOY_STATUS_VALUES),
    trigger: parseRowEnum('deploy_history.trigger', row.trigger, DEPLOY_TRIGGER_VALUES),
    action: parseRowEnum('deploy_history.action', row.action, DEPLOY_ACTION_VALUES),
    forceRecreate: row.force_recreate,
    logs: row.logs,
    createdAt: row.created_at,
    startedAt: row.started_at ?? null,
    postSuccess: parseNullableRowEnum('deploy_history.post_success', row.post_success, DEPLOY_POST_SUCCESS_VALUES),
    rollbackTo: row.rollback_to ?? undefined,
  };
}
