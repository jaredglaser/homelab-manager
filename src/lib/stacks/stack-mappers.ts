/**
 * Pure mapping functions for stack data transformations.
 * Separated from stack-service.ts to enable testing without mock.module pollution
 * (stacks.functions.test.ts mocks '@/lib/stacks/stack-service').
 */

import type { StackSummary, StackDetail, StackDeployRecord, SyncStatus } from '@/types/stacks';
import type { DeployAction, DeployRecord, DeployRequest, DeployStatus } from '@/lib/deploy/types';
import type { CancelState } from '@/lib/deploy/running-deploys';
import type { StackEntry } from '@/lib/git/manifest';
import { parseEnvNames, parseVariables } from '@/lib/stacks/parse-variables';

/**
 * Compute the sync status of a stack given its latest deploy record and the current HEAD SHA.
 * - No deploy history → 'unknown'
 * - Latest deploy failed → 'failed'
 * - Latest successful/no_change deploy SHA matches HEAD → 'in_sync'
 * - Latest deploy was cancelled → 'pending'
 * - Latest successful/no_change deploy SHA differs from HEAD → 'pending'
 */
export function computeSyncStatus(
  latestDeploy: DeployRecord | null,
  currentHeadSha: string | null,
): SyncStatus {
  if (!latestDeploy) return 'unknown';
  if (latestDeploy.status === 'failed') return 'failed';
  if (latestDeploy.status === 'in_progress') return 'in_progress';
  if (latestDeploy.status === 'pending' || latestDeploy.status === 'cancelled') return 'pending';
  const isDeployed = latestDeploy.status === 'succeeded' || latestDeploy.status === 'no_change';
  if (isDeployed && latestDeploy.commitSha === currentHeadSha) return 'in_sync';
  if (isDeployed) return 'pending';
  return 'unknown';
}

/** Map a manifest entry to a StackSummary. */
export function manifestEntryToSummary(name: string, entry: StackEntry): StackSummary {
  return {
    name,
    host: entry.host,
    syncStatus: 'unknown',
    deployMode: entry.autoDeploy ? 'auto' : 'manual',
    lastDeployAt: null,
    lastDeployStatus: null,
    containerCount: 0,
    icon: null,
  };
}

/** Map a manifest entry + compose content to a StackDetail. */
export function manifestEntryToDetail(name: string, entry: StackEntry, composeContent: string): StackDetail {
  return {
    name,
    host: entry.host,
    syncStatus: 'unknown',
    deployMode: entry.autoDeploy ? 'auto' : 'manual',
    composeContent,
    lastDeployCommitSha: null,
    currentCommitSha: '',
    variableNames: parseVariables(composeContent),
    envNames: parseEnvNames(composeContent),
    icon: null,
  };
}

/** Convert internal DeployRecord (Date) to API-facing StackDeployRecord (string). */
export function toStackDeployRecord(record: DeployRecord, cancelState?: CancelState): StackDeployRecord {
  return {
    id: record.id,
    stack: record.stack,
    host: record.host,
    commitSha: record.commitSha,
    envHash: record.envHash,
    status: record.status,
    trigger: record.trigger,
    action: record.action,
    forceRecreate: record.forceRecreate,
    logs: record.logs,
    createdAt: record.createdAt.toISOString(),
    ...(cancelState ? { cancelState } : {}),
  };
}

export interface DeployDeps {
  readCompose: (stack: string) => Promise<string>;
  getCommitSha: (composeContent: string) => Promise<string>;
  buildRequest: (input: { stack: string; host: string; composeContent: string; commitSha: string; action: DeployAction; forceRecreate?: boolean }) => DeployRequest;
  executePipeline: (request: DeployRequest) => Promise<{ deployId?: number; logs: string; status: DeployStatus }>;
}

const TRIGGER_ACTION_NOUNS: Record<DeployAction, string> = {
  deploy: 'Deploy',
  update: 'Image update',
  teardown: 'Teardown',
};

/** The pipeline refused to start, for example because another deploy of the stack is running. */
export class DeployNotStartedError extends Error {
  constructor({ stack, host, action }: { stack: string; host: string; action: DeployAction }, reason: string) {
    super(`${TRIGGER_ACTION_NOUNS[action]} of ${host}/${stack} could not be started: ${reason}`);
    this.name = 'DeployNotStartedError';
  }
}

/** Testable deploy handler: takes deps instead of importing them. */
export async function handleTriggerDeploy(
  deps: DeployDeps,
  params: { stack: string; host: string; action: DeployAction; forceRecreate?: boolean },
): Promise<{ deployId: number; status: DeployStatus; logs: string }> {
  let composeContent = '';
  try {
    composeContent = await deps.readCompose(params.stack);
  } catch {
    if (params.action === 'deploy' || params.action === 'update') {
      throw new Error(`No compose file found for stack "${params.host}/${params.stack}"`);
    }
  }

  const commitSha = await deps.getCommitSha(composeContent);

  const request = deps.buildRequest({
    stack: params.stack,
    host: params.host,
    composeContent,
    commitSha,
    action: params.action,
    forceRecreate: params.forceRecreate,
  });

  const result = await deps.executePipeline(request);
  if (result.deployId === undefined) {
    throw new DeployNotStartedError(params, result.logs);
  }
  return { deployId: result.deployId, status: result.status, logs: result.logs };
}
