import { AgentClientError, type AgentClient } from '@/lib/clients/agent-client';
import type { AgentEnvFileCheck } from '@homelab-manager/agent/types';
import type { DeployRepository, InsertDeployParams, QueuedDeploy } from '@/lib/database/repositories/deploy-repository';
import type { HostRepository, ManagedHost } from '@/lib/database/repositories/host-repository';
import type { DeployRecord, DeployRequest, DeployStatus, SecretResolver } from '@/lib/deploy/types';
import { boundComposeLogs } from '@/lib/deploy/bounded-log-buffer';
import { computeHash, detectChanges } from '@/lib/deploy/change-detection';
import { copiesValuesIntoContainers, parseBracedNames, parseEnvNames } from '@/lib/stacks/parse-variables';
import { hostNotAnsweringMessage } from '@/lib/errors/agent-messages';
import { foreignEnvFileMessage } from '@/lib/errors/agent-route-failure-copy';
import { isStacksRepositoryMissing, STACKS_REPOSITORY_MISSING_MESSAGE } from '@/lib/errors/server-fn-error-copy';

const FAILURE_LOG_TAIL_CHARS = 2000;

interface PipelineResult {
  status: DeployStatus;
  logs: string;
  deployId?: number;
}

/**
 * Writes to the stacks git repo. The pipeline calls this after a successful
 * teardown when `postSuccess: 'removeFromManifest'` is set.
 */
export interface StackRepoWriter {
  removeStackFromManifest(stackName: string): Promise<{ commitSha: string }>;
}

interface PipelineDeps {
  deployRepo: DeployRepository;
  hostsRepo: HostRepository;
  agentClientFactory: (agentUrl: string, signer: () => Promise<string>, hostName?: string) => AgentClient | Promise<AgentClient>;
  /** Checked before each action, so that a host that is off fails it within seconds and not after the action's own limit of minutes. */
  hostAnswers: (host: ManagedHost) => Promise<boolean>;
  secretResolver: SecretResolver;
  /** Resolve a JWT signer closure for a given host. */
  tokenResolver: (host: ManagedHost) => Promise<() => Promise<string>>;
  /** Writes to the stacks git repo for postSuccess hooks. */
  stackRepoWriter: StackRepoWriter;
  /** Runs the background dispatch for update actions. Defaults to fire-and-forget.
   *  Tests inject a collector so terminal-state assertions can await completions. */
  runDetached?: (fn: () => Promise<void>) => void;
  /** Fires after a successful update dispatch so panel update state converges. Tests record the call. */
  onUpdateSuccess?: (stack: string, host: string, completedAt: number) => void;
}

/** By now the containers are gone, so the refusal's own "nothing was changed" would be false. */
function manifestDeleteFailure(err: unknown): string {
  if (isStacksRepositoryMissing(err)) return STACKS_REPOSITORY_MISSING_MESSAGE;
  return err instanceof Error ? err.message : String(err);
}

function dispatchFailureMessage(err: unknown, host: string): string {
  if (err instanceof AgentClientError && err.code === 'foreign_env_file') return foreignEnvFileMessage(host);
  return err instanceof Error ? err.message : String(err);
}

interface ResolvedEnv {
  content: string;
  /** False when every variable is empty. `content` can still name them. */
  hasValues: boolean;
}

/**
 * Trigger-agnostic deploy pipeline.
 * Validates -> detects changes -> resolves secrets -> dispatches to agent -> records result.
 */
export class DeployPipeline {
  private readonly deployRepo: DeployRepository;
  private readonly hostsRepo: HostRepository;
  private readonly agentClientFactory: PipelineDeps['agentClientFactory'];
  private readonly hostAnswers: PipelineDeps['hostAnswers'];
  private readonly secretResolver: SecretResolver;
  private readonly tokenResolver: PipelineDeps['tokenResolver'];
  private readonly stackRepoWriter: StackRepoWriter;
  private readonly runDetached: PipelineDeps['runDetached'];
  private readonly onUpdateSuccess: PipelineDeps['onUpdateSuccess'];

  constructor(deps: PipelineDeps) {
    this.deployRepo = deps.deployRepo;
    this.hostsRepo = deps.hostsRepo;
    this.agentClientFactory = deps.agentClientFactory;
    this.hostAnswers = deps.hostAnswers;
    this.secretResolver = deps.secretResolver;
    this.tokenResolver = deps.tokenResolver;
    this.stackRepoWriter = deps.stackRepoWriter;
    this.runDetached = deps.runDetached;
    this.onUpdateSuccess = deps.onUpdateSuccess;
  }

  /**
   * @param queuedAt Original queue timestamp when redispatching a drained
   * request. Passed back to enqueueDeploy if the request gets re-queued so it
   * can never replace a newer queued push.
   */
  async execute(request: DeployRequest, queuedAt?: Date): Promise<PipelineResult> {
    // 1. Validate: host exists in managed_hosts
    const host = await this.hostsRepo.findByName(request.host);
    if (!host) {
      throw new Error(`Host "${request.host}" not found in managed_hosts. Add it via the Hosts page first.`);
    }

    // 2. Change detection (skip for teardown -- always execute those)
    let composeHash = '';
    let envHash = '';
    const resolvedEnv = await this.resolveEnv(request);

    if (request.action === 'deploy' && request.trigger !== 'manual_rollback') {
      const previousDeploy = await this.deployRepo.getLatestSuccessful(request.stack, request.host);
      const changeResult = detectChanges(request.composeContent, resolvedEnv.content, previousDeploy);
      composeHash = changeResult.composeHash;
      envHash = changeResult.envHash;

      if (!changeResult.changed && request.trigger === 'git_push' && !request.forceRecreate) {
        let deployId: number | undefined;
        try {
          deployId = await this.deployRepo.insertDeploy({
            stack: request.stack,
            host: request.host,
            commitSha: request.commitSha,
            composeHash,
            envHash,
            status: 'no_change',
            trigger: request.trigger,
            action: request.action,
            forceRecreate: request.action === 'deploy' ? request.forceRecreate : false,
            postSuccess: request.postSuccess ?? null,
          });
        } catch (err) {
          console.error(`Failed to insert no_change deploy record for stack "${request.stack}":`, err);
          return { status: 'no_change', logs: 'No changes detected, skipping deploy', deployId: undefined };
        }

        // postSuccess is only set for teardown actions, which never reach the no_change path.
        // This branch exists only for future-proofing if new action types are added.
        if (deployId !== undefined && request.postSuccess === 'removeFromManifest') {
          try {
            await this.removeFromManifest(request.stack, deployId);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error(
              `[Pipeline] postSuccess manifest delete failed for "${request.stack}" (no_change path):`,
              err,
            );
            try {
              await this.deployRepo.updateStatus(
                deployId,
                'failed',
                `No change, but manifest delete failed: ${errMsg}`,
              );
            } catch (updateErr) {
              console.error('[Pipeline] Failed to record postSuccess failure status:', updateErr);
            }
            try {
              await this.deployRepo.notifyStackChange(request.stack, request.host, {
                deployId,
                status: 'failed',
                action: request.action,
                trigger: request.trigger,
                message: errMsg,
              });
            } catch (notifyErr) {
              console.error(`Failed to notify stack change for "${request.stack}":`, notifyErr);
            }
            return { status: 'failed', logs: errMsg, deployId };
          }
        }

        try {
          // deployId is always set here: the only early return above (insertDeploy
          // failure) happens inside the try/catch before this point.
          await this.deployRepo.notifyStackChange(request.stack, request.host, {
            deployId: deployId as number,
            status: 'no_change',
            action: request.action,
            trigger: request.trigger,
          });
        } catch (err) {
          console.error(`Failed to notify stack change for "${request.stack}":`, err);
        }
        return { status: 'no_change', logs: 'No changes detected, skipping deploy', deployId };
      }
    } else if (request.action === 'update') {
      // Hashes must match the deploy path exactly: a later identical deploy
      // detects no_change against this row via getLatestSuccessful.
      composeHash = computeHash(request.composeContent);
      envHash = computeHash(resolvedEnv.content);
    }

    const insertParams = {
      stack: request.stack,
      host: request.host,
      commitSha: request.commitSha,
      composeHash,
      envHash,
      status: 'pending' as DeployStatus,
      trigger: request.trigger,
      action: request.action,
      forceRecreate: request.action === 'deploy' ? request.forceRecreate : false,
      postSuccess: request.postSuccess ?? null,
    };

    // 3. Atomic insert: the partial unique index rejects if an active deploy exists
    const deployId = await this.deployRepo.insertDeployIfNoActive(insertParams);

    if (deployId === null) {
      // A git push blocked by an active deploy must not be dropped: the newest
      // commit would silently never deploy. Queue it for dispatch after the
      // active deploy reaches a terminal state. UI triggers keep the immediate
      // failed response so the user sees the conflict right away.
      if (request.trigger === 'git_push') {
        return this.queueBlockedPush(request, insertParams, queuedAt);
      }
      return { status: 'failed', logs: await this.describeActiveDeploy(request.stack, request.host) };
    }

    // Deduplicate older pending deploys for this stack+host
    try {
      await this.deployRepo.deduplicatePending(request.stack, request.host, deployId);
    } catch (err) {
      console.error(`Failed to deduplicate pending deploys for stack "${request.stack}":`, err);
    }

    // 5. If not auto-approved, stop here (UI will show pending state)
    if (!request.autoApproved) {
      return { status: 'pending', logs: 'Awaiting manual approval', deployId };
    }

    // 6. Mark as in_progress
    try {
      await this.deployRepo.updateStatus(deployId, 'in_progress');
    } catch (err) {
      const errorMsg = `Failed to mark deploy as in_progress: ${err instanceof Error ? err.message : String(err)}`;
      console.error(errorMsg, err);
      try {
        await this.deployRepo.updateStatus(deployId, 'failed', errorMsg);
      } catch (dbErr) {
        console.error(`Failed to record deploy failure for deploy ${deployId}:`, dbErr);
      }
      return { status: 'failed', logs: errorMsg, deployId };
    }
    await this.notifyInProgress(request, deployId);

    // 7. Dispatch to agent. Image updates hold the agent call for up to 16 min
    // (10-min pull budget + 5-min up). A request held that long is treated as
    // replayable by proxies/browsers and a replay is rejected by the unique
    // index. Acknowledge immediately and let the terminal outcome reach clients
    // through the stack-status channel.
    if (request.action === 'update') {
      this.dispatchDetached(host, request, resolvedEnv, deployId);
      return { status: 'in_progress', logs: 'Image update started', deployId };
    }
    return this.dispatch(host, request, resolvedEnv, deployId);
  }

  /**
   * Resume a pending deploy (after manual approval).
   * Performs the same env merge / secret resolution that execute uses.
   */
  async resumePending(deployId: number, host: ManagedHost, request: DeployRequest): Promise<PipelineResult> {
    const claimed = await this.deployRepo.claimPending(deployId);
    if (!claimed) {
      return { status: 'failed', logs: `Deploy ${deployId} is not in pending state or was already approved`, deployId };
    }
    await this.notifyInProgress(request, deployId);

    let resolvedEnv: ResolvedEnv;
    try {
      resolvedEnv = await this.resolveEnv(request);
    } catch (err) {
      const errorMsg = `Secret resolution failed: ${err instanceof Error ? err.message : String(err)}`;
      console.error(errorMsg, err);
      try {
        await this.deployRepo.updateStatus(deployId, 'failed', errorMsg);
      } catch (dbErr) {
        console.error(`Failed to record deploy failure for deploy ${deployId}:`, dbErr);
      }
      try {
        await this.deployRepo.notifyStackChange(request.stack, request.host, {
          deployId,
          status: 'failed',
          action: request.action,
          trigger: request.trigger,
          message: errorMsg,
        });
      } catch (notifyErr) {
        console.error(`Failed to notify stack change for deploy ${deployId} ("${request.stack}" on "${request.host}"):`, notifyErr);
      }
      await this.drainQueue(request.stack, request.host);
      return { status: 'failed', logs: errorMsg, deployId };
    }

    if (request.action === 'update') {
      this.dispatchDetached(host, request, resolvedEnv, deployId);
      return { status: 'in_progress', logs: 'Image update started', deployId };
    }
    return this.dispatch(host, request, resolvedEnv, deployId);
  }

  /** Fire-and-forget dispatch. dispatch() records expected failures itself.
   *  A crash outside that (bug, OOM, unhandled rejection) fails the row here
   *  so the user can retry immediately instead of waiting out the watchdog. */
  private dispatchDetached(
    host: ManagedHost,
    request: DeployRequest,
    env: ResolvedEnv,
    deployId: number,
  ): void {
    const run = () =>
      this.dispatch(host, request, env, deployId)
        .then(() => undefined)
        .catch(async (err: unknown) => {
          console.error(
            `Background dispatch crashed for deploy ${deployId} ("${request.stack}" on "${host.name}"):`,
            err,
          );
          const message = err instanceof Error ? err.message : String(err);
          try {
            await this.deployRepo.updateStatus(deployId, 'failed', `Background dispatch crashed: ${message}`);
          } catch (dbErr) {
            console.error(`Failed to record deploy failure for deploy ${deployId}:`, dbErr);
          }
          try {
            await this.deployRepo.notifyStackChange(request.stack, host.name, {
              deployId,
              status: 'failed',
              action: request.action,
              trigger: request.trigger,
              message: `Background dispatch crashed: ${message}`,
            });
          } catch (notifyErr) {
            console.error(`Failed to notify stack change for deploy ${deployId} ("${request.stack}" on "${host.name}"):`, notifyErr);
          }
          await this.drainQueue(request.stack, host.name);
        });
    if (this.runDetached) {
      this.runDetached(run);
    } else {
      void run();
    }
  }

  private async notifyInProgress(request: DeployRequest, deployId: number): Promise<void> {
    try {
      await this.deployRepo.notifyStackChange(request.stack, request.host, {
        deployId,
        status: 'in_progress',
        action: request.action,
        trigger: request.trigger,
      });
    } catch (err) {
      console.error(`Failed to notify deploy ${deployId} start for "${request.stack}" on "${request.host}":`, err);
    }
  }

  private async describeActiveDeploy(stack: string, host: string): Promise<string> {
    const active = await this.deployRepo.getActiveDeploy(stack, host).catch((err: unknown) => {
      console.error(`[Pipeline] Failed to look up the active deploy for "${stack}" on "${host}":`, err);
      return null;
    });
    if (!active) return `Stack "${stack}" already has an active deploy`;
    const noun = ACTIVE_DEPLOY_NOUNS[active.action];
    if (active.status === 'pending') {
      return `Stack "${stack}" has ${noun} (#${active.id}) awaiting approval. Approve or reject it in the Deploys tab first.`;
    }
    return `Stack "${stack}" already has ${noun} (#${active.id}) in progress, running for ${formatElapsed(active.startedAt ?? active.createdAt)}. Wait for it to finish before starting another.`;
  }

  private async queueBlockedPush(
    request: DeployRequest,
    insertParams: InsertDeployParams,
    queuedAt?: Date,
  ): Promise<PipelineResult> {
    const logs = `Stack "${request.stack}" has an active deploy; queued commit ${request.commitSha} for dispatch after it completes`;
    let won: boolean;
    try {
      won = await this.deployRepo.enqueueDeploy(request, queuedAt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`[Pipeline] Failed to queue blocked git push for stack "${request.stack}":`, err);
      return { status: 'failed', logs: `Stack "${request.stack}" already has an active deploy and queueing failed: ${errMsg}` };
    }

    if (!won) {
      return { status: 'no_change', logs: `Queued commit ${request.commitSha} superseded by a newer push` };
    }

    const deployId = await this.recordQueuedDeploy(request, insertParams, logs);
    return deployId === null ? { status: 'queued', logs } : { status: 'queued', logs, deployId };
  }

  /**
   * Write the `queued` deploy_history marker so a blocked push is visible in the
   * history list and on the stack-status channel. Best-effort: the queue row is
   * the source of truth, so a marker failure must not fail the push.
   */
  private async recordQueuedDeploy(
    request: DeployRequest,
    insertParams: InsertDeployParams,
    logs: string,
  ): Promise<number | null> {
    try {
      const deployId = await this.deployRepo.recordQueuedDeploy({ ...insertParams, status: 'queued' });
      await this.deployRepo.notifyStackChange(request.stack, request.host, {
        deployId,
        status: 'queued',
        action: request.action,
        trigger: request.trigger,
        message: logs,
      });
      return deployId;
    } catch (err) {
      console.error(`[Pipeline] Failed to record queued deploy marker for stack "${request.stack}":`, err);
      return null;
    }
  }

  /**
   * Dispatch the newest queued git push for stack+host, if one exists. Runs
   * after a deploy reaches a terminal state. If the dequeued request loses a
   * race against a concurrent push (its insert hits the active-deploy index
   * again), execute re-enqueues it with the original queue timestamp so it
   * cannot replace a newer queued push.
   */
  private async drainQueue(stack: string, host: string): Promise<void> {
    const queued = await this.deployRepo.dequeueDeploy(stack, host).catch((err: unknown) => {
      console.error(`[Pipeline] Failed to read deploy queue for "${stack}" on "${host}":`, err);
      return null;
    });
    if (!queued) return;

    const stale = await this.findSupersedingDeploy(queued);
    if (stale) {
      const logs = `Discarded queued commit ${queued.request.commitSha}: commit ${stale.commitSha} deployed successfully after it was queued`;
      console.info(`[Pipeline] ${logs}`);
      await this.resolveQueuedMarker(queued.request, logs);
      return;
    }

    console.info(
      `[Pipeline] Dispatching queued deploy for "${stack}" on "${host}" (commit ${queued.request.commitSha})`,
    );
    await this.deployRepo.clearQueuedDeploy(stack, host).catch((err: unknown) => {
      console.error(`[Pipeline] Failed to clear queued marker for "${stack}" on "${host}":`, err);
    });
    try {
      await this.execute(queued.request, queued.queuedAt);
    } catch (err) {
      console.error(`[Pipeline] Queued deploy dispatch failed for "${stack}" on "${host}":`, err);
    }
  }

  /**
   * A dequeued request must never deploy over a newer commit. Startup recovery
   * and the watchdog both fail an active deploy without draining, so a queued
   * row can outlive the deploy it was waiting on and silently revert the stack.
   */
  private async findSupersedingDeploy(queued: QueuedDeploy): Promise<DeployRecord | null> {
    const latest = await this.deployRepo
      .getLatestSuccessful(queued.request.stack, queued.request.host)
      .catch((err: unknown) => {
        console.error(`[Pipeline] Failed to check deployed commit for "${queued.request.stack}":`, err);
        return null;
      });
    if (!latest) return null;
    if (latest.commitSha === queued.request.commitSha) return latest;
    return latest.createdAt.getTime() >= queued.queuedAt.getTime() ? latest : null;
  }

  private async resolveQueuedMarker(request: DeployRequest, logs: string): Promise<void> {
    try {
      const deployId = await this.deployRepo.failQueuedDeploy(request.stack, request.host, logs);
      if (deployId === null) return;
      await this.deployRepo.notifyStackChange(request.stack, request.host, {
        deployId,
        status: 'failed',
        action: request.action,
        trigger: request.trigger,
        message: logs,
      });
    } catch (err) {
      console.error(`[Pipeline] Failed to resolve queued marker for stack "${request.stack}":`, err);
    }
  }

  private async resolveEnv(request: DeployRequest): Promise<ResolvedEnv> {
    if (request.action !== 'deploy' && request.action !== 'update') return { content: '', hasValues: false };

    const names = parseEnvNames(request.composeContent);
    if (names.length === 0) return { content: request.envContent, hasValues: request.envContent !== '' };

    const secrets = await this.secretResolver.resolve(request.stack, names);
    // The Secrets tab stores an empty value for every name it shows, so "not set" and "set to empty" look the same here.
    // For a name in braces, empty is written to .env. Without that line `${NAME?message}` fails and `${NAME-x}` becomes x.
    // Any other name is left out when empty. Otherwise `- NAME` would give the container an empty variable instead of none.
    const braced = parseBracedNames(request.composeContent);
    const written = Object.entries(secrets).filter(([name, value]) => value !== '' || braced.has(name));
    return {
      content: buildEnvContent(request.envContent, Object.fromEntries(written)),
      hasValues: request.envContent !== '' || written.some(([, value]) => value !== ''),
    };
  }

  /** Records the hash before the agent gets the content. Otherwise a crash after the agent wrote the file would make the next deploy take it for the user's own. */
  private async prepareEnv(request: DeployRequest, env: ResolvedEnv, deployId: number): Promise<{ envContent: string; envFileCheck: AgentEnvFileCheck }> {
    await this.deployRepo.recordSentEnv(deployId, computeHash(env.content));
    const sentHashes = await this.deployRepo.getSentEnvHashes(request.stack, request.host);
    return { envContent: env.content, envFileCheck: { sentHashes, hasValues: env.hasValues } };
  }

  /**
   * Compose leaves a running container alone when only the value of a secret or config changed, so the container would
   * keep the old password after a deploy that succeeded. After a failed deploy it is unknown which value a container has.
   */
  private async needsRecreate(request: Exclude<DeployRequest, { action: 'teardown' }>, env: ResolvedEnv, deployId: number): Promise<boolean> {
    if (!copiesValuesIntoContainers(request.composeContent)) return false;
    return !(await this.deployRepo.lastDeployUsedEnv(request.stack, request.host, deployId, computeHash(env.content)));
  }

  private async dispatch(
    host: ManagedHost,
    request: DeployRequest,
    env: ResolvedEnv,
    deployId: number,
  ): Promise<PipelineResult> {
    let result;
    try {
      const signer = await this.tokenResolver(host);
      if (!(await this.hostAnswers(host))) throw new Error(hostNotAnsweringMessage(host.name));
      const agent = await this.agentClientFactory(host.agentUrl, signer, host.name);

      switch (request.action) {
        case 'deploy':
          result = await agent.deploy({
            stack: request.stack,
            composeContent: request.composeContent,
            ...(await this.prepareEnv(request, env, deployId)),
            action: 'deploy',
            forceRecreate: request.forceRecreate || (await this.needsRecreate(request, env, deployId)),
          });
          break;
        case 'teardown':
          result = await agent.teardown(request.stack);
          break;
        case 'update':
          result = await agent.update({
            stack: request.stack,
            composeContent: request.composeContent,
            ...(await this.prepareEnv(request, env, deployId)),
            forceRecreate: await this.needsRecreate(request, env, deployId),
          });
          break;
        default: {
          const _exhaustive: never = request;
          throw new Error(`Unknown deploy action: ${(_exhaustive as DeployRequest).action}`);
        }
      }
    } catch (err) {
      const errorMsg = dispatchFailureMessage(err, host.name);
      console.error(`Deploy dispatch failed for stack "${request.stack}" on host "${host.name}":`, err);
      try {
        await this.deployRepo.updateStatus(deployId, 'failed', errorMsg);
      } catch (dbErr) {
        console.error(`Failed to record deploy failure for deploy ${deployId}:`, dbErr);
      }
      try {
        await this.deployRepo.notifyStackChange(request.stack, host.name, {
          deployId,
          status: 'failed',
          action: request.action,
          trigger: request.trigger,
          message: errorMsg,
        });
      } catch (notifyErr) {
        console.error(`Failed to notify stack change for deploy ${deployId} ("${request.stack}" on "${host.name}"):`, notifyErr);
      }
      await this.drainQueue(request.stack, host.name);
      return { status: 'failed', logs: errorMsg, deployId };
    }

    // Record result outside try: a DB failure here must not be misattributed to the agent
    const finalStatus: DeployStatus = result.success ? 'succeeded' : 'failed';
    const logs = boundComposeLogs(result.logs);
    try {
      await this.deployRepo.updateStatus(deployId, finalStatus, logs);
    } catch (err) {
      console.error(
        `Failed to record deploy ${deployId} result (actual status: ${finalStatus}) for stack "${request.stack}":`,
        err,
      );
    }

    if (!result.success) {
      const exitCode = result.exitCode == null ? 'unknown' : String(result.exitCode);
      console.error(
        `Deploy dispatch failed for stack "${request.stack}" on host "${host.name}" (deploy ${deployId}, exit code ${exitCode}): ${JSON.stringify(result.logs.slice(-FAILURE_LOG_TAIL_CHARS))}`,
      );
    }

    // Post-success hook: runs after status update so a later crash can still
    // recover via startup sweep of rows with postSuccess set.
    // `no_change` is treated as success (teardown of a stack with nothing running).
    const treatAsSuccess = finalStatus === 'succeeded';
    if (treatAsSuccess && request.action === 'update' && this.onUpdateSuccess !== undefined) {
      try {
        this.onUpdateSuccess(request.stack, host.name, Date.now());
      } catch (err) {
        console.error(`[Pipeline] Failed to schedule the post-update check for "${request.stack}" on "${host.name}":`, err);
      }
    }
    if (treatAsSuccess && request.postSuccess === 'removeFromManifest') {
      try {
        await this.removeFromManifest(request.stack, deployId);
      } catch (err) {
        const errMsg = manifestDeleteFailure(err);
        console.error(
          `[Pipeline] postSuccess manifest delete failed for "${request.stack}":`,
          err,
        );
        try {
          await this.deployRepo.updateStatus(
            deployId,
            'failed',
            `Teardown succeeded but manifest delete failed: ${errMsg}`,
          );
        } catch (updateErr) {
          console.error('[Pipeline] Failed to record postSuccess failure status:', updateErr);
        }
        try {
          await this.deployRepo.notifyStackChange(request.stack, host.name, {
            deployId,
            status: 'failed',
            action: request.action,
            trigger: request.trigger,
            message: errMsg,
          });
        } catch (notifyErr) {
          console.error(`Failed to notify stack change for "${request.stack}":`, notifyErr);
        }
        await this.drainQueue(request.stack, host.name);
        return { status: 'failed', logs: errMsg, deployId };
      }
    }

    try {
      await this.deployRepo.notifyStackChange(request.stack, host.name, {
        deployId,
        status: finalStatus,
        action: request.action,
        trigger: request.trigger,
        ...(finalStatus === 'failed' ? { message: result.logs } : {}),
      });
    } catch (err) {
      console.error(`Failed to notify stack change for "${request.stack}":`, err);
    }

    await this.drainQueue(request.stack, host.name);

    return { status: finalStatus, logs, deployId };
  }

  private async removeFromManifest(stack: string, deployId: number): Promise<void> {
    await this.stackRepoWriter.removeStackFromManifest(stack);
    try {
      await this.deployRepo.clearPostSuccess(deployId);
    } catch (err) {
      console.error(`[Pipeline] Failed to mark the removal of "${stack}" as done (deploy ${deployId}):`, err);
    }
  }
}

const ACTIVE_DEPLOY_NOUNS: Record<DeployRequest['action'], string> = {
  deploy: 'a deploy',
  update: 'an image update',
  teardown: 'a teardown',
};

function formatElapsed(since: Date): string {
  const seconds = Math.max(0, Math.round((Date.now() - since.getTime()) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m`;
}

const ENV_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '"': '\\"',
  $: '\\$',
  '\n': '\\n',
  '\r': '\\r',
};

/**
 * Values are in single quotes where possible, because Compose is not always the only reader of the file. In double quotes
 * a dollar sign needs a backslash. Compose removes that backslash again, but the dotenv packages that apps use keep it
 * and return a wrong value. Double quotes are used only for a value that Compose cannot read in single quotes (with an
 * apostrophe, or a backslash at its end) or that has line breaks, which are written as \n to keep one line per name.
 */
function quoteEnvValue(value: string): string {
  const text = value.replaceAll('\0', '');
  if (!/['\n\r]|\\$/.test(text)) return `'${text}'`;
  return `"${text.replaceAll(/[\\"$\n\r]/g, (char) => ENV_ESCAPES[char])}"`;
}

/** `existingEnv` is `.env` text that came with the deploy request. It goes last, because Compose uses the last line of a repeated name and the request is more specific than a stored value. */
function buildEnvContent(existingEnv: string, secrets: Record<string, string>): string {
  const lines = Object.entries(secrets).map(([name, value]) => `${name}=${quoteEnvValue(value)}`);
  return [...lines, existingEnv].filter(Boolean).join('\n');
}
