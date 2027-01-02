import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import type {
  StackSummary,
  StackDetail,
  StackDeployRecord,
  DeployStatus,
  StackDriftReport,
  StackDriftResolutionResult,
} from '@/types/stacks';
import { stackSecretsMiddleware } from '@/middleware/stack-secrets-middleware';
import type { StackControlRequest } from '@/lib/clients/agent-client';
import { authMiddleware } from '@/middleware/auth-middleware';
import { roleMiddleware } from '@/lib/auth/role-middleware';
import {
  getStackDetailSchema,
  triggerDeploySchema,
  getDeployHistorySchema,
  saveComposeFileSchema,
  createStackSchema,
  resumeDeploySchema,
  rejectDeploySchema,
  cancelDeploySchema,
  controlStackSchema,
  resolveDriftSchema,
  getImageUpdateInfoSchema,
  getImageChangelogSchema,
  manualImageUpdateCheckSchema,
} from '@/data/stacks/schemas';
import type { ImageChangelog, ImageUpdateSummary } from '@/types/image-updates';
import type { ManualCheckResult } from '@/lib/image-updates/manual-check';

/**
 * List all stacks from the manifest with their current sync status.
 * Reads the manifest via isomorphic-git, cross-references deploy_history for status.
 */
export const listStacks = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .handler(async (): Promise<StackSummary[]> => {
    const { getStackSummaries } = await import('@/lib/stacks/stack-service');
    return getStackSummaries();
  });

/**
 * Get full detail for a single stack, including compose file content and variables.
 */
export const getStackDetail = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .validator(getStackDetailSchema)
  .handler(async ({ data }): Promise<StackDetail | null> => {
    const { getStackDetailByName } = await import('@/lib/stacks/stack-service');
    return getStackDetailByName(data.stackName);
  });



/**
 * Trigger a deploy or teardown for a stack.
 * Pass an optional commitSha to perform a rollback to that specific commit.
 */
export const triggerDeploy = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(triggerDeploySchema)
  .handler(async ({ data }): Promise<{ deployId: number; status: DeployStatus; logs: string }> => {
    const { triggerStackDeploy } = await import('@/lib/stacks/stack-service');
    return triggerStackDeploy(data);
  });

/** Approves a pending deploy via the pipeline's resumePending path. */
export const resumeDeploy = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(resumeDeploySchema)
  .handler(async ({ data }): Promise<{ deployId: number; status: DeployStatus; logs: string }> => {
    const { resumePendingDeploy } = await import('@/lib/stacks/stack-service');
    return resumePendingDeploy(data.deployId);
  });

/** Rejects a pending deploy, marking it failed with a "Manually rejected" log. */
export const rejectDeploy = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(rejectDeploySchema)
  .handler(async ({ data }): Promise<{ deployId: number }> => {
    const { rejectPendingDeploy } = await import('@/lib/stacks/stack-service');
    return rejectPendingDeploy(data.deployId);
  });

/** Stops a running deploy, or drops a push that waits for another deploy. */
export const cancelDeploy = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(cancelDeploySchema)
  .handler(async ({ data }): Promise<{ deployId: number }> => {
    const { cancelStackDeploy } = await import('@/lib/stacks/stack-service');
    return await cancelStackDeploy(data.deployId);
  });

/**
 * Scan for drift between the repo manifest and each Docker host's agent filesystem.
 * Operator-gated: the report names stacks read off host filesystems that the repo
 * does not track, which no other read path exposes.
 */
export const scanDrift = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .handler(async (): Promise<StackDriftReport> => {
    const { scanStackDrift } = await import('@/lib/stacks/stack-service');
    return scanStackDrift();
  });

/**
 * Apply a resolution to one drifted stack.
 */
export const resolveDrift = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(resolveDriftSchema)
  .handler(async ({ data }): Promise<StackDriftResolutionResult> => {
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    return resolveStackDriftItem(data);
  });

/**
 * Get deploy history for a stack.
 */
export const getDeployHistory = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .validator(getDeployHistorySchema)
  .handler(async ({ data }): Promise<StackDeployRecord[]> => {
    const { getStackDeployHistory } = await import('@/lib/stacks/stack-service');
    return getStackDeployHistory(data.stackName, data.limit);
  });

/**
 * Save compose file content (creates a git commit).
 * After a successful commit, ensures DB secret entries exist for all detected variables.
 * Returns warnings if the secrets store is unavailable; the save itself still succeeds.
 */
export const saveComposeFile = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(saveComposeFileSchema)
  .handler(async ({ data }): Promise<{ commitSha: string; warnings?: string[] }> => {
    const { saveStackComposeFile } = await import('@/lib/stacks/stack-service');
    const { parseVariables } = await import('@/lib/stacks/parse-variables');
    const result = await saveStackComposeFile(data.stackName, data.content);

    const variableNames = parseVariables(data.content);
    if (variableNames.length > 0) {
      try {
        const { databaseConnectionManager } = await import('@/lib/clients/database-client');
        const { loadDatabaseConfig } = await import('@/lib/config/database-config');
        const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
        const { loadMasterKeyring } = await import('@/lib/crypto/master-key');
        const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
        const keyring = await loadMasterKeyring();
        const repo = new StackSecretsRepository(dbClient.getPool(), keyring);
        await Promise.all(variableNames.map((name) => repo.ensureExists(data.stackName, name)));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('ensureVariablesExist failed (non-fatal):', msg);
        return { ...result, warnings: ['Could not pre-create stack variables.'] };
      }
    }

    return result;
  });

const SAFE_PATH_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]+$/;
const safePathSegment = z.string().min(1).regex(SAFE_PATH_SEGMENT_PATTERN, 'Must contain only letters, numbers, hyphens, and underscores');

const stackVariableValuesSchema = z.object({
  stackName: safePathSegment,
});

/**
 * Fetch every variable name and decrypted value for a stack in one call.
 * Backs the secrets tab, which loads all values up front for a single reveal
 * toggle and one "save all" action.
 */
export const getStackVariableValues = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator'), stackSecretsMiddleware])
  .validator(stackVariableValuesSchema)
  .handler(async ({ context, data }): Promise<Record<string, string>> => {
    const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
    const repo = new StackSecretsRepository(context.pool, context.keyring);
    return repo.getAll(data.stackName);
  });

const setVariableValueSchema = z.object({
  stackName: safePathSegment,
  variableName: safePathSegment,
  value: z.string(),
});

/**
 * Create or update a secret value.
 */
export const setVariableValue = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator'), stackSecretsMiddleware])
  .validator(setVariableValueSchema)
  .handler(async ({ context, data }): Promise<void> => {
    const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
    const repo = new StackSecretsRepository(context.pool, context.keyring);
    await repo.set(data.stackName, data.variableName, data.value);
  });

const deleteVariableSchema = z.object({
  stackName: safePathSegment,
  variableName: safePathSegment,
});

/**
 * Delete a secret for a given stack variable.
 */
export const deleteVariable = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator'), stackSecretsMiddleware])
  .validator(deleteVariableSchema)
  .handler(async ({ context, data }): Promise<void> => {
    const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
    const repo = new StackSecretsRepository(context.pool, context.keyring);
    await repo.delete(data.stackName, data.variableName);
  });

/**
 * List managed host names for use in the create stack dialog host selector.
 */
export const listManagedHostNames = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .handler(async (): Promise<string[]> => {
    const { getManagedHostNames } = await import('@/lib/stacks/stack-service');
    return getManagedHostNames();
  });

/**
 * Create a new stack: adds an empty compose file and updates the manifest in one commit.
 */
export const createStack = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(createStackSchema)
  .handler(async ({ data }): Promise<{ commitSha: string }> => {
    const { createStackInRepo } = await import('@/lib/stacks/stack-service');
    return createStackInRepo(data.stackName, data.host, data.autoDeploy);
  });

const deleteStackSchema = z.object({
  stackName: z.string().min(1),
  teardown: z.boolean(),
});

/**
 * Delete a stack from the git repo. If `teardown` is true, dispatches a
 * teardown via the deploy pipeline and awaits its completion; the pipeline's
 * postSuccess hook removes the manifest entry once the agent reports success.
 * If `teardown` is false, removes the stack from the manifest synchronously.
 */
export const deleteStack = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(deleteStackSchema)
  .handler(async ({ data }): Promise<
    | { status: 'removed'; commitSha: string }
    | { status: 'teardown-pending'; deployId: number }
  > => {
    const { deleteStackFromRepo } = await import('@/lib/stacks/stack-service');
    return deleteStackFromRepo(data.stackName, data.teardown);
  });

const updateStackSettingsSchema = z.object({
  stackName: z.string().min(1),
  host: z.string().min(1),
  autoDeploy: z.boolean(),
});

/**
 * Update stack settings (host assignment and deploy mode) by writing to manifest.yaml.
 */
export const updateStackSettings = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(updateStackSettingsSchema)
  .handler(async ({ data }): Promise<{ commitSha: string }> => {
    const { updateManifest } = await import('@/lib/git/editor-operations');
    return updateManifest({
      stackName: data.stackName,
      host: data.host,
      autoDeploy: data.autoDeploy,
      author: { name: 'homelab-manager', email: 'homelab-manager@localhost' },
    });
  });


const ensureVariablesExistSchema = z.object({
  stackName: safePathSegment,
  variableNames: z.array(safePathSegment),
});

/**
 * Ensure all given variable names have an entry in the secrets store.
 * Variables that already exist are left untouched; missing ones are created with an empty value.
 */
export const ensureVariablesExist = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator'), stackSecretsMiddleware])
  .validator(ensureVariablesExistSchema)
  .handler(async ({ context, data }): Promise<void> => {
    const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
    const repo = new StackSecretsRepository(context.pool, context.keyring);
    await Promise.all(
      data.variableNames.map((name) => repo.ensureExists(data.stackName, name)),
    );
  });

export const getImageUpdateInfo = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .validator(getImageUpdateInfoSchema)
  .handler(async ({ data }): Promise<ImageUpdateSummary[]> => {
    const { getImageUpdateSummaries } = await import('@/lib/image-updates/image-update-service');
    return getImageUpdateSummaries(data.stack, data.host);
  });

export const getImageChangelog = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .validator(getImageChangelogSchema)
  .handler(async ({ data }): Promise<ImageChangelog> => {
    const { getImageChangelog } = await import('@/lib/image-updates/image-update-service');
    return getImageChangelog(data.stack, data.host, data.image);
  });

/** Re-check a stack's (or one image's) update state on demand and persist the verdict. */
export const checkImageUpdates = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(manualImageUpdateCheckSchema)
  .handler(async ({ data }): Promise<ManualCheckResult> => {
    const { runManualImageUpdateCheck } = await import('@/lib/image-updates/manual-check');
    return runManualImageUpdateCheck(data.stack, data.host, data.image, data.beforeUpdate);
  });

/**
 * Directly start, stop, or restart a stack or individual service on its agent host.
 * Bypasses the deploy pipeline; no deploy history record is created.
 */
export const controlStack = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(controlStackSchema)
  .handler(async ({ data }): Promise<void> => {
    const { controlStackForHost } = await import('@/lib/stacks/stack-service');
    const req: StackControlRequest = data.scope === 'service'
      ? { stack: data.stack, scope: 'service', service: data.service }
      : { stack: data.stack, scope: 'stack' };
    await controlStackForHost(data.host, data.action, req);
  });
