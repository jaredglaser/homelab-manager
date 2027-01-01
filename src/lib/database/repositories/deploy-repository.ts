import type { Pool } from 'pg';
import type { DeployAction, DeployChangeOutcome, DeployPostSuccess, DeployRecord, DeployRequest, DeployStatus, DeployTrigger } from '@/lib/deploy/types';
import { DEPLOY_ACTION_VALUES, DEPLOY_POST_SUCCESS_VALUES, DEPLOY_STATUS_VALUES, DEPLOY_TRIGGER_VALUES } from '@/lib/deploy/types';
import { computeHash } from '@/lib/deploy/change-detection';
import { parseNullableRowEnum, parseRowEnum, readRowEnum } from '@/lib/database/repositories/row-enum';
import { failedDeployReason, truncateDeployMessage } from '@/lib/stacks/deploy-outcome-toast';

export interface QueuedDeploy {
  request: DeployRequest;
  queuedAt: Date;
}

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
  queued_at: Date;
}

interface DeployQueueMarkerRow {
  stack: string;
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

export class DeployRepository {
  constructor(private readonly pool: Pool) {}

  async insertDeploy(params: InsertDeployParams): Promise<number> {
    const result = await this.pool.query<DeployIdRow>(
      `INSERT INTO deploy_history (stack, host, commit_sha, compose_hash, env_hash, status, trigger, action, force_recreate, post_success)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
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
      ]
    );
    return result.rows[0].id;
  }

  /**
   * Atomically insert a deploy record, relying on the partial unique index
   * (idx_deploy_one_active_per_stack_host) to reject duplicates.
   * Returns the new deploy id, or null if an active deploy already exists.
   */
  async insertDeployIfNoActive(params: InsertDeployParams): Promise<number | null> {
    try {
      return await this.insertDeploy(params);
    } catch (err: unknown) {
      if (isActiveDeployConflict(err)) return null;
      throw err;
    }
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
    // Stamp started_at the first time a row enters in_progress so the watchdog
    // can age it from when it actually began, not from insert time.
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
      throw new Error(`Deploy record ${id} not found when updating status to "${status}"`);
    }
  }

  /**
   * Atomically claim a pending deploy by transitioning it to 'in_progress'.
   * The WHERE clause guards against concurrent approvals: only one caller will
   * see rowCount > 0. Returns true if this caller won the race, false if the
   * deploy was already claimed (or no longer exists).
   */
  async claimPending(id: number): Promise<boolean> {
    // Stamp started_at on claim: a pending row may have sat awaiting approval
    // for far longer than the watchdog threshold, and the watchdog ages from
    // started_at so it doesn't fail the deploy the instant it begins.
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
   * Queue a git-push deploy request that was blocked by an active deploy.
   * One row per stack+host (PK): a newer request replaces the queued one, so
   * only the newest blocked push survives. The conditional upsert keeps the
   * row with the later queued_at, so a drained request that gets re-enqueued
   * after losing a race cannot replace a newer queued push.
   *
   * @returns false when a newer queued request won and this one was dropped.
   */
  async enqueueDeploy(request: DeployRequest, queuedAt?: Date): Promise<boolean> {
    const result = await this.pool.query<DeployQueueMarkerRow>(
      `INSERT INTO deploy_queue (stack, host, request, queued_at)
       VALUES ($1, $2, $3, COALESCE($4, NOW()))
       ON CONFLICT (stack, host) DO UPDATE
         SET request = EXCLUDED.request, queued_at = EXCLUDED.queued_at
         WHERE deploy_queue.queued_at <= EXCLUDED.queued_at
       RETURNING stack`,
      [request.stack, request.host, JSON.stringify(request), queuedAt ?? null]
    );
    return result.rows.length > 0;
  }

  /** Remove and return the queued deploy for stack+host, or null when none is queued. */
  async dequeueDeploy(stack: string, host: string): Promise<QueuedDeploy | null> {
    const result = await this.pool.query<DeployQueueRow>(
      `DELETE FROM deploy_queue
       WHERE stack = $1 AND host = $2
       RETURNING request, queued_at`,
      [stack, host]
    );
    if (result.rows.length === 0) return null;
    return {
      request: result.rows[0].request,
      queuedAt: result.rows[0].queued_at,
    };
  }

  /**
   * Insert the `queued` deploy_history marker that makes a blocked push visible
   * in the history list, replacing any marker the superseded push left behind.
   */
  async recordQueuedDeploy(params: InsertDeployParams): Promise<number> {
    await this.clearQueuedDeploy(params.stack, params.host);
    return await this.insertDeploy({ ...params, status: 'queued' });
  }

  async clearQueuedDeploy(stack: string, host: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM deploy_history
       WHERE stack = $1 AND host = $2 AND status = 'queued'`,
      [stack, host]
    );
  }

  /** Resolve the `queued` marker to a terminal status. Returns its id, or null when no marker exists. */
  async failQueuedDeploy(stack: string, host: string, logs: string): Promise<number | null> {
    const result = await this.pool.query<DeployIdRow>(
      `UPDATE deploy_history
       SET status = 'failed', logs = $3
       WHERE stack = $1 AND host = $2 AND status = 'queued'
       RETURNING id`,
      [stack, host, logs]
    );
    if (result.rows.length === 0) return null;
    return result.rows[0].id;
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
   */
  async recoverStuckDeploys(logMessage: string, uptimeSeconds: number): Promise<StuckDeployRow[]> {
    // A git push that waits for approval must survive a restart. Any other pending deploy was cut off in the moment
    // before it started, and would block its stack for good. A pending push with Auto Deploy on was cut off in the
    // same way, but looks like one that waits: it holds back later pushes until someone approves or rejects it.
    // A start in the future is from before a power cut, on a machine whose clock came back wrong, like a Raspberry Pi
    // without a battery. Without that condition, the deploy would stay in progress and block its stack.
    const result = await this.pool.query<StuckDeployQueryRow>(
      `UPDATE deploy_history
       SET status = 'failed', logs = $1
       WHERE (status = 'in_progress' OR (status = 'pending' AND trigger <> 'git_push'))
         AND (COALESCE(started_at, created_at) < NOW() - make_interval(secs => $2)
           OR COALESCE(started_at, created_at) > NOW())
       RETURNING id, stack, host, action, trigger`,
      [logMessage, uptimeSeconds],
    );
    return result.rows.flatMap(toStuckDeployRow);
  }

  /**
   * Fails in_progress deploys older than thresholdMinutes, overwriting `logs`
   * with `logMessage`. Returns the timed-out rows.
   */
  async timeoutStuckDeploys(
    thresholdMinutes: number,
    logMessage: string,
  ): Promise<StuckDeployRow[]> {
    // Age from started_at (when the deploy entered in_progress), falling back
    // to created_at for legacy rows written before started_at existed.
    const result = await this.pool.query<StuckDeployQueryRow>(
      `UPDATE deploy_history
       SET status = 'failed', logs = $2
       WHERE status = 'in_progress'
         AND COALESCE(started_at, created_at) < NOW() - make_interval(mins => $1)
       RETURNING id, stack, host, action, trigger`,
      [thresholdMinutes, logMessage],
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
  };
}
