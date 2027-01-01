import { describe, it, expect, beforeEach, spyOn } from 'bun:test';
import { MAX_MESSAGE_LENGTH } from '@/lib/stacks/deploy-outcome-toast';
import type { Pool } from 'pg';
import { DeployRepository, type InsertDeployParams } from '../deploy-repository';
import { resetDegradedRowEnums } from '@/lib/database/repositories/row-enum';
import { createMockPool } from '@/lib/test/mock-pool';
import { computeHash } from '@/lib/deploy/change-detection';
import type { DeployRequest } from '@/lib/deploy/types';

describe('DeployRepository', () => {
  let repo: DeployRepository;
  let mock: ReturnType<typeof createMockPool>;

  beforeEach(() => {
    resetDegradedRowEnums();
    mock = createMockPool();
    repo = new DeployRepository(mock.pool);
  });

  describe('insertDeploy', () => {
    it('inserts a deploy record and returns the id', async () => {
      mock.pushResult([{ id: 42 }]);
      const id = await repo.insertDeploy({
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        composeHash: 'hash1',
        envHash: 'hash2',
        status: 'pending',
        trigger: 'git_push',
        action: 'deploy',
      });

      expect(id).toBe(42);
      expect(mock.queries[0].sql).toContain('INSERT INTO deploy_history');
      expect(mock.queries[0].sql).toContain('post_success');
      expect(mock.queries[0].params).toEqual([
        'plex', 'homeserver', 'abc123', 'hash1', 'hash2', 'pending', 'git_push', 'deploy', false, null,
      ]);
    });

    it('persists postSuccess when set', async () => {
      mock.pushResult([{ id: 43 }]);
      await repo.insertDeploy({
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        composeHash: 'h1',
        envHash: 'h2',
        status: 'pending',
        trigger: 'ui',
        action: 'teardown',
        postSuccess: 'removeFromManifest',
      });
      const params = mock.queries[0].params;
      expect(params[params.length - 1]).toBe('removeFromManifest');
    });
  });

  describe('getById', () => {
    it('returns null when deploy does not exist', async () => {
      mock.pushResult([]);
      const result = await repo.getById(999);
      expect(result).toBeNull();
    });

    it('returns the deploy record with the id passed through unchanged', async () => {
      mock.pushResult([{
        id: 42,
        stack: 'plex',
        host: 'homeserver',
        commit_sha: 'abc123',
        compose_hash: 'hash1',
        env_hash: 'hash2',
        status: 'pending',
        trigger: 'git_push',
        action: 'deploy',
        force_recreate: false,
        logs: null,
        created_at: new Date('2026-01-01'),
        post_success: null,
      }]);

      const result = await repo.getById(42);
      expect(result).not.toBeNull();
      expect(result!.id).toBe(42);
      expect(result!.stack).toBe('plex');
      expect(result!.status).toBe('pending');
    });

    it('throws when the persisted status is outside the union', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([{
        id: 42,
        stack: 'plex',
        host: 'homeserver',
        commit_sha: 'abc123',
        compose_hash: 'hash1',
        env_hash: 'hash2',
        status: 'abandoned',
        trigger: 'git_push',
        action: 'deploy',
        logs: null,
        created_at: new Date('2026-01-01'),
      }]);

      await expect(repo.getById(42)).rejects.toThrow('Unrecognized deploy_history.status value');
      errorSpy.mockRestore();
    });
  });

  it('recordRollbackCommit keeps the version that was rolled back to', async () => {
    await repo.recordRollbackCommit(42, 'abc123');
    expect(mock.queries[0].sql).toBe('UPDATE deploy_history SET rollback_to = commit_sha, commit_sha = $2 WHERE id = $1');
    expect(mock.queries[0].params).toEqual([42, 'abc123']);
  });

  describe('claimPending', () => {
    it('returns true when the deploy was successfully claimed', async () => {
      mock.pushResult([{}]); // 1 row affected
      const result = await repo.claimPending(42);

      expect(result).toBe(true);
      expect(mock.queries[0].sql).toContain("status = 'in_progress'");
      expect(mock.queries[0].sql).toContain("status = 'pending'");
      expect(mock.queries[0].params).toEqual([42]);
    });

    it('returns false when the deploy was already claimed or not found', async () => {
      mock.pushResult([]); // 0 rows affected
      const result = await repo.claimPending(42);

      expect(result).toBe(false);
    });
  });

  describe('rejectPending', () => {
    it('returns true when the deploy was successfully rejected and writes the log message', async () => {
      mock.pushResult([{}]);
      const result = await repo.rejectPending(42, 'Manually rejected');

      expect(result).toBe(true);
      expect(mock.queries[0].sql).toContain("status = 'failed'");
      expect(mock.queries[0].sql).toContain("status = 'pending'");
      expect(mock.queries[0].params).toEqual([42, 'Manually rejected']);
    });

    it('returns false when the deploy is no longer pending', async () => {
      mock.pushResult([]);
      const result = await repo.rejectPending(42, 'Manually rejected');

      expect(result).toBe(false);
    });
  });

  describe('updateStatus', () => {
    it('updates status and logs for a deploy record', async () => {
      mock.pushResult([{}]); // 1 row affected
      await repo.updateStatus(42, 'succeeded', 'deployment complete');

      expect(mock.queries[0].sql).toContain('UPDATE deploy_history');
      expect(mock.queries[0].params).toEqual([42, 'succeeded', 'deployment complete']);
    });

    it('throws when deploy record does not exist', async () => {
      mock.pushResult([]); // 0 rows affected
      await expect(repo.updateStatus(999, 'failed')).rejects.toThrow('Deploy record 999 not found');
    });
  });

  describe('getLatestSuccessful', () => {
    it('returns null when no successful deploy exists', async () => {
      mock.pushResult([]);
      const result = await repo.getLatestSuccessful('plex', 'homeserver');
      expect(result).toBeNull();
    });

    it('returns the latest successful deploy with the id passed through unchanged', async () => {
      mock.pushResult([{
        id: 10,
        stack: 'plex',
        host: 'homeserver',
        commit_sha: 'abc123',
        compose_hash: 'hash1',
        env_hash: 'hash2',
        status: 'succeeded',
        trigger: 'git_push',
        action: 'deploy',
        force_recreate: false,
        logs: 'ok',
        created_at: new Date('2026-01-01'),
        post_success: null,
      }]);

      const result = await repo.getLatestSuccessful('plex', 'homeserver');
      expect(result).not.toBeNull();
      expect(result!.id).toBe(10);
      expect(result!.stack).toBe('plex');
      expect(result!.composeHash).toBe('hash1');
    });
  });

  describe('hasActiveDeployForStack', () => {
    it('returns false when no active deploy exists', async () => {
      mock.pushResult([{ count: '0' }]);
      const result = await repo.hasActiveDeployForStack('plex', 'homeserver');
      expect(result).toBe(false);
      expect(mock.queries[0].params).toEqual(['plex', 'homeserver']);
    });

    it('returns true when an active deploy exists', async () => {
      mock.pushResult([{ count: '1' }]);
      const result = await repo.hasActiveDeployForStack('plex', 'homeserver');
      expect(result).toBe(true);
    });
  });

  describe('getActiveDeploy', () => {
    it('returns null when no pending or in_progress row exists', async () => {
      mock.pushResult([]);
      expect(await repo.getActiveDeploy('plex', 'homeserver')).toBeNull();
      expect(mock.queries[0].sql).toContain("status IN ('pending', 'in_progress')");
      expect(mock.queries[0].params).toEqual(['plex', 'homeserver']);
    });

    it('returns the active row as a DeployRecord', async () => {
      mock.pushResult([{
        id: 12,
        stack: 'plex',
        host: 'homeserver',
        commit_sha: 'abc123',
        compose_hash: 'hash1',
        env_hash: 'hash2',
        status: 'in_progress',
        trigger: 'ui',
        action: 'update',
        force_recreate: false,
        logs: null,
        created_at: new Date('2026-01-01T00:00:00Z'),
        started_at: new Date('2026-01-01T00:05:00Z'),
        post_success: null,
      }]);
      const result = await repo.getActiveDeploy('plex', 'homeserver');
      expect(result).toMatchObject({
        id: 12,
        status: 'in_progress',
        action: 'update',
        trigger: 'ui',
        startedAt: new Date('2026-01-01T00:05:00Z'),
      });
    });
  });

  describe('insertDeployIfNoActive', () => {
    const insertParams = {
      stack: 'plex',
      host: 'homeserver',
      commitSha: 'abc123',
      composeHash: 'hash1',
      envHash: 'hash2',
      status: 'pending' as const,
      trigger: 'git_push' as const,
      action: 'deploy' as const,
    };

    it('returns the deploy id when no active deploy exists', async () => {
      mock.pushResult([{ id: 42 }]);
      const id = await repo.insertDeployIfNoActive(insertParams);
      expect(id).toBe(42);
    });

    it('returns null when the active-deploy unique constraint is violated', async () => {
      const violationPool = {
        query: async () => {
          const err = new Error('duplicate key') as Error & { code: string; constraint: string };
          err.code = '23505';
          err.constraint = 'idx_deploy_one_active_per_stack_host';
          throw err;
        },
      } as any;
      const violationRepo = new DeployRepository(violationPool);

      const id = await violationRepo.insertDeployIfNoActive(insertParams);
      expect(id).toBeNull();
    });

    it('re-throws unique violations from other constraints', async () => {
      const violationPool = {
        query: async () => {
          const err = new Error('duplicate key') as Error & { code: string; constraint: string };
          err.code = '23505';
          err.constraint = 'some_other_unique_index';
          throw err;
        },
      } as any;
      const violationRepo = new DeployRepository(violationPool);

      await expect(violationRepo.insertDeployIfNoActive(insertParams)).rejects.toThrow('duplicate key');
    });

    it('re-throws non-unique-violation errors', async () => {
      const errorPool = {
        query: async () => { throw new Error('connection lost'); },
      } as any;
      const errorRepo = new DeployRepository(errorPool);

      await expect(errorRepo.insertDeployIfNoActive(insertParams)).rejects.toThrow('connection lost');
    });
  });

  it('replaces the env hash of a deploy with that of what was sent', async () => {
    mock.pushResult([]);
    await repo.recordSentEnv(42, 'sent');
    expect(mock.queries[0].sql).toContain('SET env_hash = $2 WHERE id = $1');
    expect(mock.queries[0].params).toEqual([42, 'sent']);
  });

  it('reads the hashes of what was sent whatever the outcome, without those of an empty env', async () => {
    mock.pushResult([{ env_hash: 'h1' }, { env_hash: 'h2' }]);
    expect(await repo.getSentEnvHashes('plex', 'homeserver')).toEqual(['h1', 'h2']);
    expect(mock.queries[0].sql).not.toContain('status');
    expect(mock.queries[0].sql).toContain("WHERE stack = $1 AND host = $2 AND env_hash NOT IN ('', $3)");
    expect(mock.queries[0].params).toEqual(['plex', 'homeserver', computeHash('')]);
  });

  describe('getDeployHistory', () => {
    it('returns deploy records for a stack ordered by created_at desc', async () => {
      mock.pushResult([
        {
          id: 2, stack: 'plex', host: 'homeserver', commit_sha: 'def456',
          compose_hash: 'h3', env_hash: 'h4', status: 'succeeded',
          trigger: 'ui', action: 'update', force_recreate: false, logs: null,
          created_at: new Date('2026-01-02'), post_success: null,
        },
        {
          id: 1, stack: 'plex', host: 'homeserver', commit_sha: 'abc123',
          compose_hash: 'h1', env_hash: 'h2', status: 'failed',
          trigger: 'git_push', action: 'deploy', force_recreate: false, logs: 'error',
          created_at: new Date('2026-01-01'), post_success: null,
        },
      ]);

      const records = await repo.getDeployHistory('plex', 'homeserver', 50);
      expect(records).toHaveLength(2);
      expect(records[0].id).toBe(2);
      expect(records[1].id).toBe(1);
    });
  });

  describe('the queue of git pushes', () => {
    const request: DeployRequest = {
      stack: 'plex',
      host: 'homeserver',
      commitSha: 'abc123',
      trigger: 'git_push',
      autoApproved: true,
      action: 'deploy',
      composeContent: 'services: {}',
      envContent: '',
    };
    const started: InsertDeployParams = { ...request, composeHash: 'hash1', envHash: 'hash2', status: 'in_progress' };

    it('replaces an older push of the stack and its entry in one statement, and starts a new wait for the host', async () => {
      mock.pushResult([{ id: 77 }]);
      expect(await repo.enqueueDeploy(request)).toBe(true);

      expect(mock.queries).toHaveLength(1);
      const [{ sql, params }] = mock.queries;
      expect(sql).toContain('ON CONFLICT (stack, host) DO UPDATE');
      expect(sql).toContain('host_may_be_busy = FALSE');
      expect(sql).toContain("DELETE FROM deploy_history WHERE stack = $1 AND host = $2 AND status = 'queued'");
      expect(params).toEqual(['plex', 'homeserver', JSON.stringify(request), 'abc123', 'git_push', 'deploy']);
    });

    it('reports a host that is not managed', async () => {
      mock.pushResult([]);
      expect(await repo.enqueueDeploy(request)).toBe(false);
      expect(mock.queries[0].sql).toContain('FROM managed_hosts WHERE name = $2');
    });

    it('takes a push out of the queue and records its deploy in one statement', async () => {
      mock.pushResult([{ id: 78 }]);
      expect(await repo.startQueuedDeploy(started)).toBe(78);

      expect(mock.queries).toHaveLength(1);
      const [{ sql, params }] = mock.queries;
      expect(sql).toContain("DELETE FROM deploy_queue WHERE stack = $1 AND host = $2 AND request->>'commitSha' = $3");
      expect(sql).toMatch(/INSERT INTO deploy_history [^;]*FROM waiting/);
      expect(params).toEqual(['plex', 'homeserver', 'abc123', 'hash1', 'hash2', 'in_progress', 'git_push', 'deploy', false, null]);
    });

    it('does not start a push that something newer replaced', async () => {
      mock.pushResult([]);
      expect(await repo.startQueuedDeploy(started)).toBe('gone');
    });

    it('keeps a push in the queue while the stack has an active deploy', async () => {
      const conflict = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'idx_deploy_one_active_per_stack_host' });
      const blocked = new DeployRepository({ query: () => Promise.reject(conflict) } as unknown as Pool);
      expect(await blocked.startQueuedDeploy(started)).toBe('blocked');
    });

    it('drops the waiting push in the same statement that records a newer deploy', async () => {
      mock.pushResult([{ id: 79 }]);
      await repo.insertDeployIfNoActive({ ...started, trigger: 'ui' });
      expect(mock.queries).toHaveLength(1);
      expect(mock.queries[0].sql).toContain('DELETE FROM deploy_queue WHERE stack = $1 AND host = $2 RETURNING stack');
      // Reading from `waiting` makes PostgreSQL take the row in deploy_queue first. The other order can deadlock with a Cancel.
      expect(mock.queries[0].sql).toContain('DELETE FROM deploy_history USING waiting');
    });

    it('drops only the push that was asked for', async () => {
      await repo.dropQueuedDeploy(request);
      expect(mock.queries[0].sql).toContain("request->>'commitSha' = $3");
      expect(mock.queries[0].params).toEqual(['plex', 'homeserver', 'abc123']);
    });

    it('reads the waiting push of a stack with its entry', async () => {
      mock.pushResult([{ request, deploy_id: 77 }]);
      expect(await repo.getQueuedDeploy('plex', 'homeserver')).toEqual({ request, deployId: 77 });
      mock.pushResult([]);
      expect(await repo.getQueuedDeploy('plex', 'homeserver')).toBeNull();
    });

    it('leaves out the pushes whose host may still be busy when it lists what can start after a restart', async () => {
      mock.pushResult([{ request }]);
      expect(await repo.getWaitingStacks()).toEqual([{ stack: 'plex', host: 'homeserver', autoApproved: true }]);
      expect(mock.queries[0].sql).toContain('WHERE NOT host_may_be_busy ORDER BY queued_at');
    });
  });

  describe('cancelQueuedDeploy', () => {
    it.each([[[{}], true], [[], false]])('with %j changed it returns %p', async (changed, cancelled) => {
      mock.pushResult(changed);
      expect(await repo.cancelQueuedDeploy(7)).toBe(cancelled);
      expect(mock.queries[0].params).toEqual([7]);
    });
  });

  describe('getLatestRun', () => {
    it('returns null when nothing ran yet', async () => {
      mock.pushResult([]);
      expect(await repo.getLatestRun('plex', 'homeserver')).toBeNull();
    });

    it('reads the version that a rollback put back', async () => {
      mock.pushResult([{
        id: 5, stack: 'plex', host: 'homeserver', commit_sha: 'new', compose_hash: '', env_hash: '', status: 'succeeded',
        trigger: 'manual_rollback', action: 'deploy', force_recreate: true, logs: null, created_at: new Date('2026-01-01'),
        started_at: new Date('2026-01-01'), post_success: null, rollback_to: 'old',
      }]);
      expect(await repo.getLatestRun('plex', 'homeserver')).toMatchObject({ commitSha: 'new', rollbackTo: 'old' });
    });

    it('leaves out records that never reached the host', async () => {
      mock.pushResult([{
        id: 5, stack: 'plex', host: 'homeserver', commit_sha: 'abc', compose_hash: 'h1', env_hash: 'h2', status: 'cancelled',
        trigger: 'git_push', action: 'deploy', force_recreate: false, logs: null, created_at: new Date('2026-01-01'),
        started_at: new Date('2026-01-01'), post_success: null,
      }]);
      expect((await repo.getLatestRun('plex', 'homeserver'))?.status).toBe('cancelled');
      expect(mock.queries[0].sql).toContain("started_at IS NOT NULL OR status = 'succeeded'");
    });
  });

  describe('getPendingDeploys', () => {
    it('returns pending deploys ordered by created_at asc', async () => {
      mock.pushResult([
        {
          id: 5, stack: 'plex', host: 'homeserver', commit_sha: 'abc',
          compose_hash: 'h1', env_hash: 'h2', status: 'pending',
          trigger: 'git_push', action: 'deploy', force_recreate: false, logs: null,
          created_at: new Date('2026-01-01'), post_success: null,
        },
      ]);

      const records = await repo.getPendingDeploys();
      expect(records).toHaveLength(1);
      expect(records[0].id).toBe(5);
      expect(records[0].status).toBe('pending');
    });
  });

  describe('getLatestDeployPerStack', () => {
    it('returns an empty array when no deploys exist', async () => {
      mock.pushResult([]);
      const records = await repo.getLatestDeployPerStack();
      expect(records).toHaveLength(0);
    });

    it('returns one record per stack with DISTINCT ON semantics', async () => {
      mock.pushResult([
        {
          id: 10, stack: 'plex', host: 'homeserver', commit_sha: 'sha1',
          compose_hash: 'h1', env_hash: 'h2', status: 'succeeded',
          trigger: 'git_push', action: 'deploy', force_recreate: false, logs: null,
          created_at: new Date('2026-01-02'), post_success: null,
        },
        {
          id: 20, stack: 'traefik', host: 'homeserver', commit_sha: 'sha2',
          compose_hash: 'h3', env_hash: 'h4', status: 'failed',
          trigger: 'ui', action: 'update', force_recreate: false, logs: 'error',
          created_at: new Date('2026-01-01'), post_success: null,
        },
      ]);

      const records = await repo.getLatestDeployPerStack();
      expect(records).toHaveLength(2);
      expect(records[0].id).toBe(10);
      expect(records[0].stack).toBe('plex');
      expect(records[0].status).toBe('succeeded');
      expect(records[1].id).toBe(20);
      expect(records[1].stack).toBe('traefik');
      expect(records[1].status).toBe('failed');
    });

    it('uses DISTINCT ON (stack, host) ordered by stack, host, created_at DESC', async () => {
      mock.pushResult([]);
      await repo.getLatestDeployPerStack();
      expect(mock.queries[0].sql).toContain('DISTINCT ON (stack, host)');
      expect(mock.queries[0].sql).toContain('ORDER BY stack, host, created_at DESC');
    });
  });

  describe('notifyStackChange', () => {
    it('sends JSON NOTIFY with type discriminator', async () => {
      await repo.notifyStackChange('plex', 'homeserver');

      expect(mock.queries).toHaveLength(1);
      expect(mock.queries[0].sql).toContain("pg_notify('deploy_change'");
      expect(mock.queries[0].params).toEqual([JSON.stringify({ type: 'deploy_changed', stack: 'plex', host: 'homeserver' })]);
    });

    it('nests outcome fields under a single outcome object when provided', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'ui',
      });

      expect(mock.queries[0].params).toEqual([JSON.stringify({
        type: 'deploy_changed',
        stack: 'plex',
        host: 'homeserver',
        outcome: {
          deployId: 42,
          status: 'succeeded',
          action: 'deploy',
          trigger: 'ui',
        },
      })]);
    });

    it('takes the last non-empty line of a failed outcome message', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'failed',
        action: 'deploy',
        trigger: 'git_push',
        message: 'Container app Pulling\nContainer app Pulled\nError response from daemon: pull access denied\n\n',
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect(payload.outcome.message).toBe('Error response from daemon: pull access denied');
    });

    it('names the host in the reason for a used port', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'failed',
        action: 'deploy',
        trigger: 'ui',
        message: 'Bind for 0.0.0.0:3001 failed: port is already allocated',
      });

      expect(mock.queries[0].params[0]).toContain('Port 3001 is already in use on homeserver.');
    });

    it('takes the first line of a message on any other outcome', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'git_push',
        message: 'first line of logs\nsecond line should be dropped',
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect(payload.outcome.message).toBe('first line of logs');
    });

    it('strips control characters including embedded nulls from the message', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'failed',
        action: 'deploy',
        trigger: 'ui',
        message: 'bad' + String.fromCharCode(0) + 'value' + String.fromCharCode(1) + 'here',
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect(payload.outcome.message).toBe('badvaluehere');
    });

    it('truncates the message to the length limit', async () => {
      const longMessage = 'x'.repeat(300);
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'ui',
        message: longMessage,
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect(payload.outcome.message).toBe('x'.repeat(MAX_MESSAGE_LENGTH));
    });

    it('does not truncate mid-surrogate-pair', async () => {
      // One less than the limit in 'x' chars, then a surrogate-pair emoji (2 UTF-16 code units)
      // straddling the limit: the emoji must be dropped whole.
      const longMessage = 'x'.repeat(MAX_MESSAGE_LENGTH - 1) + '\u{1F600}' + 'y'.repeat(10);
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'ui',
        message: longMessage,
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect(payload.outcome.message).toBe('x'.repeat(MAX_MESSAGE_LENGTH - 1));
    });

    it('omits the message field when no message is given', async () => {
      await repo.notifyStackChange('plex', 'homeserver', {
        deployId: 42,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'ui',
      });

      const payload = JSON.parse(mock.queries[0].params[0] as string);
      expect('message' in payload.outcome).toBe(false);
    });
  });

  describe('recoverStuckDeploys', () => {
    it('returns an empty array when no deploys are stuck', async () => {
      mock.pushResult([]);
      const rows = await repo.recoverStuckDeploys('boom', 12.5);
      expect(rows).toHaveLength(0);
      const sql = mock.queries[0].sql;
      expect(sql).toContain('UPDATE deploy_history');
      expect(sql).toContain("SET status = 'failed'");
      expect(sql).toContain('logs = $1');
      expect(sql).toContain('RETURNING deploy_history.id, deploy_history.stack, deploy_history.host, action, trigger');
      expect(mock.queries[0].params).toEqual(['boom', 12.5]);
    });

    it('leaves out a push that waits for approval, and a deploy that started after this process', async () => {
      mock.pushResult([]);
      await repo.recoverStuckDeploys('boom', 12.5);
      const sql = mock.queries[0].sql;
      expect(sql).toContain("(status = 'in_progress' OR (status = 'pending' AND trigger <> 'git_push'))");
      expect(sql).toContain('COALESCE(started_at, created_at) < NOW() - make_interval(secs => $2)');
    });

    it('marks the pushes that wait for the deploys it recovers', async () => {
      mock.pushResult([]);
      await repo.recoverStuckDeploys('boom', 12.5);
      expect(mock.queries[0].sql).toMatch(/UPDATE deploy_queue SET host_may_be_busy = TRUE\s+FROM stuck/);
    });

    it('takes a deploy whose start lies in the future, because the clock came back wrong after a power cut', async () => {
      mock.pushResult([]);
      await repo.recoverStuckDeploys('boom', 12.5);
      expect(mock.queries[0].sql).toMatch(/AND \(COALESCE\(started_at, created_at\) < .*\s+OR COALESCE\(started_at, created_at\) > NOW\(\)\)/);
    });

    it('returns the recovered rows with ids passed through unchanged', async () => {
      mock.pushResult([
        { id: 7, stack: 'plex', host: 'homeserver', action: 'deploy', trigger: 'git_push' },
        { id: 8, stack: 'traefik', host: 'other', action: 'teardown', trigger: 'ui' },
      ]);
      const rows = await repo.recoverStuckDeploys('crashed', 12.5);
      expect(rows).toEqual([
        { id: 7, stack: 'plex', host: 'homeserver', action: 'deploy', trigger: 'git_push' },
        { id: 8, stack: 'traefik', host: 'other', action: 'teardown', trigger: 'ui' },
      ]);
    });
  });

  describe('findSucceededPostSuccessDeploys', () => {
    it('returns rows with succeeded or no_change status and matching post_success', async () => {
      mock.pushResult([
        { id: 1, stack: 'plex', host: 'home', deployed_since: true },
        { id: 2, stack: 'grafana', host: 'home', deployed_since: false },
      ]);
      const rows = await repo.findSucceededPostSuccessDeploys('removeFromManifest');
      expect(rows).toEqual([
        { id: 1, stack: 'plex', host: 'home', deployedSince: true },
        { id: 2, stack: 'grafana', host: 'home', deployedSince: false },
      ]);
      const sql = mock.queries[0].sql;
      expect(sql).toContain("status IN ('succeeded', 'no_change')");
      expect(sql).toContain('post_success = $1');
      expect(mock.queries[0].params).toEqual(['removeFromManifest']);
    });

    it('returns empty array when no matching rows', async () => {
      mock.pushResult([]);
      const rows = await repo.findSucceededPostSuccessDeploys('removeFromManifest');
      expect(rows).toHaveLength(0);
    });
  });

  it('clearPostSuccess clears the flag of one row', async () => {
    mock.pushResult([]);
    await repo.clearPostSuccess(7);
    expect(mock.queries[0].sql).toContain('SET post_success = NULL WHERE id = $1');
    expect(mock.queries[0].params).toEqual([7]);
  });

  describe('persisted values outside the unions', () => {
    const deployRow = {
      id: 42,
      stack: 'plex',
      host: 'homeserver',
      commit_sha: 'abc123',
      compose_hash: 'hash1',
      env_hash: 'hash2',
      status: 'succeeded',
      trigger: 'git_push',
      action: 'deploy',
      force_recreate: false,
      logs: null,
      created_at: new Date('2026-01-01'),
      post_success: null,
    };

    it.each([
      ['action', 'restart'],
      ['trigger', 'cron'],
      ['post_success', 'notify'],
    ])('refuses a %s of %s on a full read', async (column, value) => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([{ ...deployRow, [column]: value }]);

      await expect(repo.getById(42)).rejects.toThrow(`Unrecognized deploy_history.${column} value`);
      errorSpy.mockRestore();
    });

    it('keeps the other rows of a stuck sweep when one row cannot be read, since the UPDATE has committed', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([
        { id: 7, stack: 'plex', host: 'homeserver', action: 'deploy', trigger: 'git_push' },
        { id: 8, stack: 'old', host: 'homeserver', action: 'restart', trigger: 'ui' },
        { id: 9, stack: 'traefik', host: 'other', action: 'teardown', trigger: 'ui' },
      ]);

      const rows = await repo.recoverStuckDeploys('crashed', 12.5);

      expect(rows.map((row) => row.id)).toEqual([7, 9]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0][0])).toContain('stuck deploy 8');
      expect(String(errorSpy.mock.calls[0][0])).toContain('deploy_history.action value "restart"');
      errorSpy.mockRestore();
    });

    it('logs every dropped stuck deploy, not just the first one with a given bad value', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mock.pushResult([
        { id: 8, stack: 'a', host: 'h', action: 'restart', trigger: 'ui' },
        { id: 9, stack: 'b', host: 'h', action: 'restart', trigger: 'ui' },
        { id: 10, stack: 'c', host: 'h', action: 'deploy', trigger: 'webhook' },
      ]);

      const rows = await repo.recoverStuckDeploys('crashed', 12.5);

      expect(rows).toEqual([]);
      expect(errorSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining('stuck deploy 8'),
        expect.stringContaining('stuck deploy 9'),
        expect.stringContaining('deploy_history.trigger value "webhook"'),
      ]);
      errorSpy.mockRestore();
    });
  });
});
