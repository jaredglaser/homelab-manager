/**
 * Stack service: integration layer between git management and deploy pipeline.
 * Called by server functions in src/data/stacks/functions.tsx.
 */

import type {
  StackSummary,
  StackDetail,
  StackDeployRecord,
  StackDriftItem,
  StackDriftKind,
  StackDriftReport,
  StackDriftResolution,
  StackDriftResolutionResult,
  StackDriftScanError,
} from '@/types/stacks';
import type { DeployAction, DeployRecord, DeployRequest, DeployStatus } from '@/lib/deploy/types';
import { hostNotAnsweringMessage, missingAgentKeypairError } from '@/lib/errors/agent-messages';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { AgentClientError, type AgentClient, type AgentClientConfig, type StackControlRequest } from '@/lib/clients/agent-client';
import type { AgentStackInventoryEntry, AgentStackInventoryError } from '@homelab-manager/agent/types';
import { tagDatabaseAway } from '@/lib/database/database-away';
import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import { DRIFT_HOST_SETUP_UNFINISHED_MESSAGE, DRIFT_HOST_UNREACHABLE_MESSAGE, type RepoStackSnapshot } from '@/lib/stacks/stack-drift-service';
import { adoptWouldReplaceMessage, isStacksRepositoryMissing, ROLLBACK_NOT_SAVED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { readFileFromRepo, FileNotFoundError } from '@/lib/git/repo';
import { commitToStacksRepository, openStacksRepository } from '@/lib/git/stacks-repository';
import { parseManifest } from '@/lib/git/manifest';
import { saveAndCommitFile } from '@/lib/git/editor-operations';
import { MANIFEST, composePath, driftRecoveryPath, serializeManifest } from '@/lib/stacks/stack-repo-layout';
import { boundComposeLogs, ERROR_LOG_LIMITS } from '@/lib/deploy/bounded-log-buffer';
import { createStackRepoWriter } from '@/lib/deploy/stack-repo-writer';
import {
  manifestEntryToSummary,
  manifestEntryToDetail,
  toStackDeployRecord,
  handleTriggerDeploy,
  computeSyncStatus,
} from '@/lib/stacks/stack-mappers';
import { resolveDeleteStack, type DeleteStackResult } from '@/lib/stacks/delete-stack-resolver';

/** Safe path segment: allows only alphanumeric, hyphen, and underscore. Used to validate stack names and secret keys. */
export const SAFE_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Re-exported alongside service layer for consistent mock.module() targeting in tests. */
export { resolveDeleteStack } from '@/lib/stacks/delete-stack-resolver';
export type { DeleteStackDeps, DeleteStackResult } from '@/lib/stacks/delete-stack-resolver';

/** The scan is a GET, and the production server drops one after 10 to 12 seconds, taking every host's results with it. */
const DRIFT_SCAN_TIMEOUT_MS = 8000;
export const DRIFT_SCAN_NO_ANSWER_MESSAGE =
  'The agent did not answer in time. Check that its container is running on the host, then press Refresh.';

const SYSTEM_AUTHOR = { name: 'homelab-manager', email: 'homelab-manager@localhost' };

export async function getStackSummaries(): Promise<StackSummary[]> {
  const repoPath = await openStacksRepository();

  let manifestContent: string;
  try {
    manifestContent = await readFileFromRepo(repoPath, MANIFEST);
  } catch (err) {
    if (err instanceof FileNotFoundError) return [];
    throw err;
  }

  const manifest = parseManifest(manifestContent);
  const entries = Object.entries(manifest.stacks);

  try {
    // Batch-fetch latest deploy per stack and resolve HEAD SHA in parallel
    const { databaseConnectionManager } = await import('@/lib/clients/database-client');
    const { loadDatabaseConfig } = await import('@/lib/config/database-config');
    const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
    const { default: git } = await import('isomorphic-git');
    const fs = await import('node:fs');

    const dbConfig = loadDatabaseConfig();
    const dbClient = await databaseConnectionManager.getClient(dbConfig);
    const deployRepo = new DeployRepository(dbClient.getPool());

    const [latestDeploys, headSha] = await Promise.all([
      deployRepo.getLatestDeployPerStack(),
      git.resolveRef({ fs, gitdir: repoPath, ref: 'HEAD' }).catch(() => null),
    ]);

    const latestDeployMap = new Map(latestDeploys.map((d) => [`${d.host}/${d.stack}`, d]));

    return entries.map(([name, entry]) => {
      const summary = manifestEntryToSummary(name, entry);
      summary.syncStatus = computeSyncStatus(latestDeployMap.get(`${entry.host}/${name}`) ?? null, headSha);
      return summary;
    });
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) {
      throw error;
    }
    console.error('[StackService] Failed to enrich stack summaries:', error);
    // Return manifest stacks with 'unknown' sync status when DB/git fails
    return entries.map(([name, entry]) => manifestEntryToSummary(name, entry));
  }
}

export async function getStackDetailByName(
  stackName: string,
): Promise<StackDetail | null> {
  const repoPath = await openStacksRepository();
  try {
    const manifestContent = await readFileFromRepo(repoPath, MANIFEST);
    const manifest = parseManifest(manifestContent);
    const entry = manifest.stacks[stackName];
    if (!entry) return null;

    let composeContent = '';
    try {
      composeContent = await readFileFromRepo(repoPath, composePath(stackName));
    } catch (err) {
      if (!(err instanceof FileNotFoundError)) {
        console.error(`[StackService] Unexpected error reading compose file for "${stackName}":`, err);
        throw err;
      }
      // Stack is in manifest but compose file doesn't exist yet
    }

    return manifestEntryToDetail(stackName, entry, composeContent);
  } catch (error) {
    console.error(`[StackService] Failed to load stack detail for "${stackName}":`, error);
    return null;
  }
}

export async function triggerStackDeploy(params: {
  stack: string;
  host: string;
  action: DeployAction;
  commitSha?: string;
  forceRecreate?: boolean;
  postSuccess?: 'removeFromManifest';
}): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  const { default: git } = await import('isomorphic-git');
  const fs = await import('node:fs');
  const { createDeployPipeline } = await import('@/lib/deploy/pipeline-factory');

  const { pipeline, deployRepo } = await createDeployPipeline();
  const repoPath = await openStacksRepository();

  if (params.commitSha) {
    // Rollback is always a full deploy with forceRecreate, regardless of the original action.
    const rollbackSha = params.commitSha;
    return handleTriggerDeploy({
      readCompose: (stack) =>
        readFileFromRepo(repoPath, composePath(stack), rollbackSha),
      getCommitSha: () => Promise.resolve(rollbackSha),
      buildRequest: (input): DeployRequest => ({
        stack: input.stack,
        host: input.host,
        composeContent: input.composeContent,
        commitSha: input.commitSha,
        envContent: '',
        action: 'deploy',
        trigger: 'manual_rollback',
        autoApproved: true,
        forceRecreate: true,
      }),
      executePipeline: (request) => pipeline.execute(request, () => commitRollback(request, repoPath, deployRepo)),
    }, params);
  }

  return handleTriggerDeploy({
    readCompose: (stack) => readFileFromRepo(repoPath, composePath(stack)),
    getCommitSha: () => git.resolveRef({ fs, gitdir: repoPath, ref: 'HEAD' }),
    buildRequest: (input): DeployRequest => {
      const base = {
        stack: input.stack,
        host: input.host,
        commitSha: input.commitSha,
        trigger: 'ui' as const,
        autoApproved: true,
        ...(params.postSuccess ? { postSuccess: params.postSuccess } : {}),
      };
      if (input.action === 'deploy') {
        return { ...base, action: 'deploy', composeContent: input.composeContent, envContent: '', forceRecreate: input.forceRecreate ?? false };
      }
      if (input.action === 'update') {
        return { ...base, action: 'update', composeContent: input.composeContent, envContent: '' };
      }
      return { ...base, action: input.action };
    },
    executePipeline: (request) => pipeline.execute(request),
  }, params);
}

/**
 * Puts the old compose file back as a new commit, so that the repository holds what the rollback deploys. Otherwise the
 * next deploy would bring the newer version back. Returns the commit to deploy.
 */
async function commitRollback(
  { stack, host, commitSha }: DeployRequest,
  repoPath: string,
  deployRepo: Pick<DeployRepository, 'getQueuedDeploy' | 'dropQueuedDeploy'>,
): Promise<string> {
  const path = composePath(stack);
  const olderPushes: DeployRequest[] = [];
  let newCommit: string;
  try {
    const composeContent = await readFileFromRepo(repoPath, path, commitSha);
    newCommit = await commitToStacksRepository(async (readCommittedFile) => {
      // A push enters the queue under the same lock, so this finds only one from before the new commit.
      const waiting = await deployRepo.getQueuedDeploy(stack, host);
      if (waiting) olderPushes.push(waiting.request);
      if ((await readCommittedFile(path)) === composeContent) return null;
      return {
        files: [{ path, content: composeContent }],
        message: `Roll back ${stack} to ${commitSha.slice(0, 7)}`,
        author: SYSTEM_AUTHOR,
        action: 'rollback',
      };
    });
  } catch (err) {
    if (err instanceof TaggedServerError) throw err;
    throw rollbackNotSaved(stack, err);
  }
  for (const push of olderPushes) await deployRepo.dropQueuedDeploy(push);
  return newCommit;
}

/** Without the cause on the error, because the browser would get it too. */
function rollbackNotSaved(stack: string, cause: unknown): Error {
  console.error(`[StackService] Failed to commit the rollback of "${stack}":`, cause);
  return new Error(ROLLBACK_NOT_SAVED_MESSAGE);
}

/**
 * Approve a pending deploy and run it through the pipeline's `resumePending` path.
 * Rebuilds the `DeployRequest` from the stored deploy record, reading the compose
 * file at the record's commitSha so the exact configuration that was pending is what gets deployed.
 */
export async function resumePendingDeploy(deployId: number): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { createDeployPipeline } = await import('@/lib/deploy/pipeline-factory');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const pool = dbClient.getPool();
  const deployRepo = new DeployRepository(pool);
  const hostsRepo = new HostRepository(pool);

  const deploy = await deployRepo.getById(deployId);
  if (!deploy) throw new Error(`Deploy ${deployId} not found`);
  if (deploy.status !== 'pending') {
    throw new Error(`Deploy is not pending (status: ${deploy.status})`);
  }

  const host = await hostsRepo.findByName(deploy.host);
  if (!host) throw new Error(`Host "${deploy.host}" not found in managed_hosts`);

  // Rebuild the DeployRequest. For deploy action we need compose content; read it
  // from the commit the pending deploy was recorded against so what we approve
  // is exactly what was pending.
  const request = await buildRequestFromDeployRecord(deploy);

  const { pipeline } = await createDeployPipeline();
  const result = await pipeline.resumePending(deployId, host, request);
  // resumePending returns failed (instead of throwing) when claimPending loses a
  // race or the dispatch fails. The caller toasts the outcome from the returned
  // status rather than treating every non-throw as success.
  return { deployId: result.deployId ?? deployId, status: result.status, logs: result.logs };
}

/**
 * Reject a pending deploy. Marks it as `failed` with a "Manually rejected" log
 * message and notifies subscribers so the UI refreshes.
 */
export async function rejectPendingDeploy(deployId: number): Promise<{ deployId: number }> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const deployRepo = new DeployRepository(dbClient.getPool());

  const deploy = await deployRepo.getById(deployId);
  if (!deploy) throw new Error(`Deploy ${deployId} not found`);
  if (deploy.status !== 'pending') {
    throw new Error(`Deploy is not pending (status: ${deploy.status})`);
  }

  // Atomic transition guards against rejecting a deploy that was just approved
  // by another client between the getById above and this UPDATE.
  const claimed = await deployRepo.rejectPending(deployId, 'Manually rejected');
  if (!claimed) {
    throw new Error(`Deploy ${deployId} is no longer pending (approved or rejected by another client)`);
  }
  try {
    await deployRepo.notifyStackChange(deploy.stack, deploy.host, {
      deployId,
      status: 'failed',
      action: deploy.action,
      trigger: deploy.trigger,
      message: 'Manually rejected',
    });
  } catch (err) {
    console.error(`Failed to notify stack change after rejecting deploy ${deployId}:`, err);
  }
  return { deployId };
}

export async function cancelStackDeploy(deployId: number): Promise<{ deployId: number }> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { cancelDeploy } = await import('@/lib/deploy/cancel-deploy');
  const { runningDeploys } = await import('@/lib/deploy/running-deploys');

  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  await cancelDeploy(deployId, { deployRepo: new DeployRepository(dbClient.getPool()), runningDeploys, agentFor: getAgentClientForHost });
  return { deployId };
}

async function buildRequestFromDeployRecord(
  deploy: DeployRecord,
): Promise<DeployRequest> {
  const repoPath = await openStacksRepository();
  const base = {
    stack: deploy.stack,
    host: deploy.host,
    commitSha: deploy.commitSha,
    trigger: deploy.trigger,
    autoApproved: true,
    postSuccess: deploy.postSuccess ?? undefined,
  };

  if (deploy.action === 'deploy' || deploy.action === 'update') {
    let composeContent = '';
    try {
      composeContent = await readFileFromRepo(
        repoPath,
        composePath(deploy.stack),
        deploy.commitSha,
      );
    } catch (err) {
      if (!(err instanceof FileNotFoundError)) throw err;
      console.warn(`[stack-service] compose file not found for deploy ${deploy.id}, proceeding with empty content`);
    }
    if (deploy.action === 'update') {
      return { ...base, action: 'update', composeContent, envContent: '' };
    }
    return {
      ...base,
      action: 'deploy',
      composeContent,
      envContent: '',
      forceRecreate: deploy.forceRecreate,
    };
  }

  return { ...base, action: deploy.action };
}

export async function getStackDeployHistory(
  stackName: string,
  limit: number,
): Promise<StackDeployRecord[]> {
  const repoPath = await openStacksRepository();
  const manifestContent = await readFileFromRepo(repoPath, MANIFEST);
  const manifest = parseManifest(manifestContent);
  const entry = manifest.stacks[stackName];
  if (!entry) return [];

  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const repo = new DeployRepository(dbClient.getPool());

  const { runningDeploys } = await import('@/lib/deploy/running-deploys');
  const records = await repo.getDeployHistory(stackName, entry.host, limit);
  return records.map((record) => toStackDeployRecord(record, runningDeploys.get(record.id)?.cancelState));
}

export async function saveStackComposeFile(
  stackName: string,
  content: string,
): Promise<{ commitSha: string }> {
  return saveAndCommitFile({
    filePath: composePath(stackName),
    content,
    author: SYSTEM_AUTHOR,
    message: `Update ${composePath(stackName)}`,
  });
}

export async function createStackInRepo(
  stackName: string,
  host: string,
  autoDeploy: boolean,
): Promise<{ commitSha: string }> {
  if (!SAFE_PATH_SEGMENT_PATTERN.test(stackName)) {
    throw new Error(`Invalid stack name "${stackName}": must contain only letters, numbers, hyphens, and underscores`);
  }

  // Validate host exists in managed_hosts
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const hostsRepo = new HostRepository(dbClient.getPool());
  const managedHost = await hostsRepo.findByName(host);
  if (!managedHost) throw new Error(`Host "${host}" not found in managed_hosts`);

  const commitSha = await commitToStacksRepository(async (readCommittedFile) => {
    const manifestContent = await readCommittedFile(MANIFEST);
    const manifest = manifestContent ? parseManifest(manifestContent) : { stacks: {} };

    if (manifest.stacks[stackName]) {
      throw new TaggedServerError('name_taken', `A stack named "${stackName}" already exists. Choose another name.`, 'stackName');
    }

    manifest.stacks[stackName] = { host, autoDeploy };

    return {
      files: [
        { path: composePath(stackName), content: '' },
        { path: MANIFEST, content: serializeManifest(manifest) },
      ],
      message: `Add stack: ${stackName} on ${host}`,
      author: SYSTEM_AUTHOR,
    };
  });

  return { commitSha };
}

export async function deleteStackFromRepo(
  stackName: string,
  teardown: boolean,
): Promise<DeleteStackResult> {
  const repoPath = await openStacksRepository();

  const manifestContent = await readFileFromRepo(repoPath, MANIFEST);
  const manifest = parseManifest(manifestContent);
  const entry = manifest.stacks[stackName];
  if (!entry) throw new Error(`Stack "${stackName}" not found in manifest`);

  const { host } = entry;

  // Check for active deploys
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const pool = dbClient.getPool();

  const deployRepo = new DeployRepository(pool);
  const hasActive = await deployRepo.hasActiveDeployForStack(stackName, host);
  if (hasActive) {
    throw new Error(`Stack "${host}/${stackName}" has an active deploy in progress, cannot delete`);
  }

  return resolveDeleteStack(stackName, host, teardown, {
    triggerDeploy: (params) => triggerStackDeploy(params),
    // Same implementation the async teardown path uses (stack-repo-writer.ts):
    // one remove-stack-from-manifest sequence for both delete paths.
    commitRemoveFromManifest: (sn) => createStackRepoWriter().removeStackFromManifest(sn),
  });
}

export async function getManagedHostNames(): Promise<string[]> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');

  const hosts = await tagDatabaseAway(async () => {
    const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
    return await new HostRepository(dbClient.getPool()).findAll();
  });
  return hosts.map((h) => h.name);
}

async function dispatchControlAction(
  agent: AgentClient,
  action: 'start' | 'stop' | 'restart',
  req: StackControlRequest,
): Promise<{ success: boolean; logs: string }> {
  switch (action) {
    case 'start':   return agent.start(req);
    case 'stop':    return agent.stop(req);
    case 'restart': return agent.restart(req);
    default: {
      const _exhaustive: never = action;
      throw new Error(`Unknown action: ${_exhaustive}`);
    }
  }
}

/**
 * What an AgentClient needs to reach a host, signing requests with that host's Ed25519
 * private key decrypted from `agent_keypairs` via the master keyring.
 */
async function getAgentConnection(host: string): Promise<AgentClientConfig> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { AgentKeypairsRepository } = await import('@/lib/database/repositories/agent-keypairs-repository');
  const { AgentTlsCertificatesRepository } = await import('@/lib/database/repositories/agent-tls-certificates-repository');
  const { signAgentJwt } = await import('@/lib/crypto/agent-jwt');
  const { loadMasterKeyring } = await import('@/lib/crypto/master-key');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const pool = dbClient.getPool();

  const hostsRepo = new HostRepository(pool);
  const managedHost = await hostsRepo.findByName(host);
  if (!managedHost) throw new Error(`Host "${host}" not found in managed_hosts`);

  const keyring = await loadMasterKeyring();
  const agentKeypairs = new AgentKeypairsRepository(pool, keyring);
  const tlsCerts = new AgentTlsCertificatesRepository(pool);
  const privateKey = await agentKeypairs.getPrivateKeyForHost(managedHost.name);
  if (!privateKey) throw missingAgentKeypairError(managedHost.name);

  const signer = () => signAgentJwt(privateKey, managedHost.name);
  let caCertPem: string | null = null;
  try {
    caCertPem = await tlsCerts.getCertForHost(managedHost.name);
  } catch (err) {
    console.error(
      `[StackService] TLS cert lookup failed for ${managedHost.name}:`,
      err instanceof Error ? err.message : err,
    );
  }
  return { agentUrl: managedHost.agentUrl, signer, caCertPem };
}

async function getAgentClientForHost(host: string): Promise<AgentClient> {
  const { AgentClient } = await import('@/lib/clients/agent-client');
  return new AgentClient(await getAgentConnection(host));
}

async function getAnsweringAgentClient(host: string): Promise<AgentClient> {
  const { AgentClient } = await import('@/lib/clients/agent-client');
  const { hostAnswers } = await import('@/lib/services/agent-health-service');
  const connection = await getAgentConnection(host);
  if (!(await hostAnswers(connection.agentUrl, connection.caCertPem))) throw new Error(hostNotAnsweringMessage(host));
  return new AgentClient(connection);
}

export async function controlStackForHost(
  host: string,
  action: 'start' | 'stop' | 'restart',
  req: StackControlRequest,
): Promise<void> {
  const agent = await getAgentClientForHost(host);

  let result: { success: boolean; logs: string };
  try {
    result = await dispatchControlAction(agent, action, req);
  } catch (err) {
    console.error(`[StackService] controlStack ${action} failed for "${req.stack}" on "${host}":`, err);
    throw err;
  }
  if (!result.success) {
    const msg = `docker compose ${action} failed: ${boundComposeLogs(result.logs, ERROR_LOG_LIMITS)}`;
    console.error(`[StackService] ${msg} (host: ${host})`);
    throw new Error(msg);
  }
}

async function loadRepoStacks(repoPath: string): Promise<RepoStackSnapshot[]> {
  let manifestContent: string;
  try {
    manifestContent = await readFileFromRepo(repoPath, MANIFEST);
  } catch (err) {
    // A missing manifest means there are no stacks yet. Rethrow anything else so
    // a corrupt git ODB cannot masquerade as "every agent stack is untracked".
    if (err instanceof FileNotFoundError) return [];
    console.error('[StackService] loadRepoStacks: failed to read manifest:', err);
    throw err;
  }

  const manifest = parseManifest(manifestContent);
  const { computeHash } = await import('@/lib/deploy/change-detection');

  return Promise.all(
    Object.entries(manifest.stacks).map(async ([stack, entry]) => {
      let composeContent = '';
      let composeMissing = false;
      try {
        composeContent = await readFileFromRepo(repoPath, composePath(stack));
      } catch (err) {
        if (!(err instanceof FileNotFoundError)) throw err;
        composeMissing = true;
      }

      return {
        stack,
        host: entry.host,
        autoDeploy: entry.autoDeploy,
        composeHash: computeHash(composeContent),
        composeMissing,
      } satisfies RepoStackSnapshot;
    }),
  );
}

interface DriftScanInputs {
  repoStacks: RepoStackSnapshot[];
  hosts: ManagedHost[];
  latestDeploys: DeployRecord[];
  currentHeadSha: string | null;
}

async function loadDriftScanInputs(): Promise<DriftScanInputs> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { default: git } = await import('isomorphic-git');
  const fs = await import('node:fs');

  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  const pool = dbClient.getPool();
  const repoPath = await openStacksRepository();

  const [repoStacks, hosts, latestDeploys, currentHeadSha] = await Promise.all([
    loadRepoStacks(repoPath),
    new HostRepository(pool).findAll(),
    new DeployRepository(pool).getLatestDeployPerStack(),
    git.resolveRef({ fs, gitdir: repoPath, ref: 'HEAD' }).catch(() => null),
  ]);

  return { repoStacks, hosts, latestDeploys, currentHeadSha };
}

function driftScanFailureMessage(err: unknown): string {
  if (err instanceof AgentClientError && err.wasUnreachable) return DRIFT_HOST_UNREACHABLE_MESSAGE;
  return err instanceof Error ? err.message : String(err);
}

async function getStackInventoryBefore(deadline: AbortSignal, host: string): ReturnType<AgentClient['getStackInventory']> {
  deadline.throwIfAborted();
  const expired = new Promise<never>((_resolve, reject) => {
    deadline.addEventListener('abort', () => reject(new Error('drift scan deadline passed')), { once: true });
  });
  const inventory = getAgentClientForHost(host).then((agent) => agent.getStackInventory(deadline));
  return await Promise.race([inventory, expired]);
}

/**
 * Compare the repo manifest against each Docker host's on-disk stack inventory.
 * Read-only: one agent inventory call per host, no writes anywhere.
 */
export async function scanStackDrift(): Promise<StackDriftReport> {
  const deadline = AbortSignal.timeout(DRIFT_SCAN_TIMEOUT_MS);
  const { buildStackDriftReport } = await import('@/lib/stacks/stack-drift-service');
  const { repoStacks, hosts, latestDeploys, currentHeadSha } = await loadDriftScanInputs();

  const dockerHosts = hosts
    .filter((host) => host.capabilities.docker === true)
    .map((host) => ({ name: host.name, status: host.status, dockerEnabled: true }));

  const agentStacksByHost = new Map<string, AgentStackInventoryEntry[]>();
  const agentStackErrorsByHost = new Map<string, AgentStackInventoryError[]>();
  const scanErrors: StackDriftScanError[] = [];

  const dockerHostNames = new Set(dockerHosts.map((host) => host.name));
  for (const repoHost of new Set(repoStacks.map((stack) => stack.host))) {
    if (!dockerHostNames.has(repoHost)) {
      scanErrors.push({ host: repoHost, message: 'Host is not managed or is not Docker-capable; drift scan skipped.' });
    }
  }

  // Every path inside must report through scanErrors: an uncaught throw would
  // abort the other host scans and lose visibility on hosts that are reachable.
  await Promise.all(dockerHosts.map(async (host) => {
    if (host.status === 'pending') {
      scanErrors.push({ host: host.name, message: DRIFT_HOST_SETUP_UNFINISHED_MESSAGE });
      return;
    }
    try {
      const inventory = await getStackInventoryBefore(deadline, host.name);
      agentStacksByHost.set(host.name, inventory.stacks);
      if (inventory.errors.length > 0) agentStackErrorsByHost.set(host.name, inventory.errors);
    } catch (err) {
      console.error(
        `[StackService] drift scan failed for host "${host.name}":`,
        deadline.aborted ? `no answer within ${DRIFT_SCAN_TIMEOUT_MS / 1000} seconds` : err,
      );
      scanErrors.push({ host: host.name, message: deadline.aborted ? DRIFT_SCAN_NO_ANSWER_MESSAGE : driftScanFailureMessage(err) });
    }
  }));

  const report = buildStackDriftReport({
    repoStacks,
    hosts: dockerHosts,
    latestDeploys,
    currentHeadSha,
    agentStacksByHost,
    agentStackErrorsByHost,
    scanErrors,
  });

  for (const anomaly of report.hostAnomalies) {
    console.warn(`[StackService] ${anomaly.message}`);
  }

  return report;
}

/**
 * Re-classify drift for one stack on one host. Runs the same
 * `buildStackDriftReport` gate the full scan runs, so a resolution can never act
 * on a stack the scan would not report as drifted.
 */
async function rescanDriftItem(
  agent: AgentClient,
  host: string,
  stack: string,
): Promise<StackDriftItem | null> {
  const { buildStackDriftReport } = await import('@/lib/stacks/stack-drift-service');
  const [{ repoStacks, hosts, latestDeploys, currentHeadSha }, inventory] = await Promise.all([
    loadDriftScanInputs(),
    agent.getStackInventory(),
  ]);

  const managedHost = hosts.find((entry) => entry.name === host);
  if (!managedHost || managedHost.capabilities.docker !== true) {
    throw new Error(`Host "${host}" is not a Docker-capable managed host.`);
  }

  const report = buildStackDriftReport({
    repoStacks: repoStacks.filter((entry) => entry.host === host),
    hosts: [{ name: host, dockerEnabled: true }],
    latestDeploys,
    currentHeadSha,
    agentStacksByHost: new Map([[host, inventory.stacks]]),
    agentStackErrorsByHost: new Map([[host, inventory.errors]]),
    scanErrors: [],
  });

  const unreadable = inventory.errors.find((error) => error.name === stack);
  if (unreadable) {
    throw new Error(
      `The agent on "${host}" could not read "${host}/${stack}": ${unreadable.message}. Refresh the drift scan and retry.`,
    );
  }

  return report.items.find((item) => item.stack === stack) ?? null;
}

/**
 * Commit the host's copy of a compose file into the repo before a resolution
 * destroys it. Every failure here throws, and every caller awaits it before the
 * destructive step, so a failed capture aborts the resolution with the host
 * untouched.
 */
async function captureAgentCompose(
  agent: AgentClient,
  host: string,
  stack: string,
  kind: StackDriftKind,
  resolution: StackDriftResolution,
): Promise<string> {
  const capturedAt = new Date().toISOString();
  try {
    const { composeContent } = await agent.getStackCompose(stack);
    if (!composeContent.trim()) {
      throw new Error('The agent returned an empty compose file, so there is nothing to recover from.');
    }
    return await commitToStacksRepository(() => ({
      files: [{ path: driftRecoveryPath(host, stack, capturedAt), content: composeContent }],
      message: `Archive ${host}/${stack} compose before ${resolution} of ${kind} drift (${capturedAt})`,
      author: SYSTEM_AUTHOR,
      action: 'archive',
    }));
  } catch (err) {
    if (isStacksRepositoryMissing(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[StackService] drift capture failed for "${host}/${stack}":`, err);
    throw new Error(
      `Could not archive the host copy of "${host}/${stack}"; ${resolution} aborted and the host was left untouched. ${message}`,
      { cause: err },
    );
  }
}

async function adoptAgentCompose(
  agent: AgentClient,
  host: string,
  stack: string,
  kind: StackDriftKind,
): Promise<string> {
  const { composeContent } = await agent.getStackCompose(stack);

  return commitToStacksRepository(async (readCommittedFile) => {
    const manifestContent = await readCommittedFile(MANIFEST);
    const manifest = manifestContent ? parseManifest(manifestContent) : { stacks: {} };
    const entry = manifest.stacks[stack] ?? { host, autoDeploy: false };
    if (entry.host !== host) throw new Error(adoptWouldReplaceMessage(stack, entry.host));
    manifest.stacks[stack] = entry;

    return {
      files: [
        { path: composePath(stack), content: composeContent },
        { path: MANIFEST, content: serializeManifest(manifest) },
      ],
      message: `Adopt ${host}/${stack} compose from the host (${kind} drift)`,
      author: SYSTEM_AUTHOR,
    };
  });
}

async function teardownOnAgent(
  agent: AgentClient,
  host: string,
  stack: string,
  recoveryCommitSha: string,
): Promise<void> {
  const result = await agent.teardown(stack);
  if (!result.success) {
    throw new Error(
      `docker compose down failed for "${host}/${stack}"; the host may be partly torn down, and re-running this resolution is safe. The host copy is archived in ${recoveryCommitSha.slice(0, 7)}. ${boundComposeLogs(result.logs, ERROR_LOG_LIMITS)}`,
    );
  }
}

async function deployAfterCapture(
  host: string,
  stack: string,
  recoveryCommitSha: string,
): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  try {
    return await triggerStackDeploy({ stack, host, action: 'deploy', forceRecreate: true });
  } catch (err) {
    if (isStacksRepositoryMissing(err)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[StackService] drift redeploy failed for "${host}/${stack}":`, err);
    throw new Error(
      `Could not start the redeploy of "${host}/${stack}"; the host compose file may already be overwritten, and re-running this resolution is safe. The host copy is archived in ${recoveryCommitSha.slice(0, 7)}. ${message}`,
      { cause: err },
    );
  }
}

const EMPTY_RESOLUTION = {
  recoveryCommitSha: null,
  commitSha: null,
  deployId: null,
  deployStatus: null,
  deployLogs: null,
} satisfies Omit<StackDriftResolutionResult, 'host' | 'stack' | 'kind' | 'resolution'>;

/**
 * Apply a resolution to a single drifted stack.
 *
 * Re-scans before acting so a stale click from an old report cannot drive a
 * destructive resolution against state that has since changed, and archives the
 * host's compose into the repo before any step that would otherwise leave it
 * unrecoverable (`untracked` teardown, `content` overwrite).
 */
export async function resolveStackDriftItem(input: {
  host: string;
  stack: string;
  kind: StackDriftKind;
  resolution: StackDriftResolution;
}): Promise<StackDriftResolutionResult> {
  const { host, stack, kind, resolution } = input;

  if (!SAFE_PATH_SEGMENT_PATTERN.test(stack)) {
    throw new Error(`Invalid stack name "${stack}": must contain only letters, numbers, hyphens, and underscores`);
  }

  await openStacksRepository();
  const agent = await getAnsweringAgentClient(host);
  const current = await rescanDriftItem(agent, host, stack);

  if (!current) {
    throw new Error(`"${host}/${stack}" is no longer drifted. Refresh the drift scan and retry.`);
  }
  if (current.kind !== kind) {
    throw new Error(
      `"${host}/${stack}" drift changed from ${kind} to ${current.kind} since the scan. Refresh the drift scan and retry.`,
    );
  }

  const base = { host, stack, kind, resolution };

  if (kind === 'ghost' && resolution === 'trust_repo') {
    const deploy = await triggerStackDeploy({ stack, host, action: 'deploy' });
    return { ...base, ...EMPTY_RESOLUTION, deployId: deploy.deployId, deployStatus: deploy.status, deployLogs: deploy.logs };
  }

  if (kind === 'ghost' && resolution === 'trust_agent') {
    const { commitSha } = await createStackRepoWriter().removeStackFromManifest(stack);
    return { ...base, ...EMPTY_RESOLUTION, commitSha };
  }

  if (kind !== 'ghost' && resolution === 'trust_agent') {
    return { ...base, ...EMPTY_RESOLUTION, commitSha: await adoptAgentCompose(agent, host, stack, kind) };
  }

  // `trust_repo` and `remove` are the same operation on an untracked stack: the
  // repo tracks no version to restore, so trusting it means the stack should not run.
  if (kind === 'untracked') {
    const recoveryCommitSha = await captureAgentCompose(agent, host, stack, kind, resolution);
    await teardownOnAgent(agent, host, stack, recoveryCommitSha);
    return { ...base, ...EMPTY_RESOLUTION, recoveryCommitSha };
  }

  if (resolution === 'remove') {
    throw new Error(`Resolution "remove" does not apply to ${kind} drift on "${host}/${stack}".`);
  }

  const recoveryCommitSha = await captureAgentCompose(agent, host, stack, kind, resolution);
  const deploy = await deployAfterCapture(host, stack, recoveryCommitSha);
  return { ...base, ...EMPTY_RESOLUTION, recoveryCommitSha, deployId: deploy.deployId, deployStatus: deploy.status, deployLogs: deploy.logs };
}
