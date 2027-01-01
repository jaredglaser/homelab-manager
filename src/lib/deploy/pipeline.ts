import { AgentClientError, type AgentClient } from '@/lib/clients/agent-client';
import type { AgentEnvFileCheck } from '@homelab-manager/agent/types';
import { DeployRecordMissingError, type DeployRepository, type WaitingStack } from '@/lib/database/repositories/deploy-repository';
import type { HostRepository, ManagedHost } from '@/lib/database/repositories/host-repository';
import type { AgentDeployResponse, DeployRequest, DeployStatus, SecretResolver } from '@/lib/deploy/types';
import { SecretDecryptionError } from '@/lib/database/repositories/stack-secrets-repository';
import { liveDeploys } from '@/lib/deploy/live-deploys';
import { boundComposeLogs } from '@/lib/deploy/bounded-log-buffer';
import { computeHash, detectChanges } from '@/lib/deploy/change-detection';
import { runningDeploys } from '@/lib/deploy/running-deploys';
import type { ComposeRunListener } from '@/lib/clients/agent-compose-stream';
import { retry } from '@/lib/utils/backoff';
import { parseBracedNames, parseEnvNames } from '@/lib/stacks/parse-variables';
import { hostNotAnsweringMessage } from '@/lib/errors/agent-messages';
import { foreignEnvFileMessage } from '@/lib/errors/agent-route-failure-copy';
import { isStacksRepositoryMissing, STACKS_REPOSITORY_MISSING_MESSAGE } from '@/lib/errors/server-fn-error-copy';

const FAILURE_LOG_TAIL_CHARS = 2000;
const PUSH_REPLACED = 'A newer push or deploy replaced this one';

interface PipelineResult {
  status: DeployStatus;
  logs: string;
  deployId?: number;
}

export interface StackRepoWriter {
  /** The pipeline calls this after a successful teardown when `postSuccess: 'removeFromManifest'` is set. */
  removeStackFromManifest(stackName: string): Promise<{ commitSha: string }>;
  hasStackOnHost(stackName: string, host: string): Promise<boolean>;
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
  /** Runs what goes on after the request was answered. Defaults to fire-and-forget.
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
   * A git push has to wait in the queue before this. Starting it takes it out.
   * @param commit Writes the version to deploy to the stacks repository and returns its commit. It runs once nothing can
   * refuse the deploy any more, so a refused deploy leaves no commit.
   */
  async execute(request: DeployRequest, commit?: () => Promise<string>): Promise<PipelineResult> {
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
      // A deploy that failed, was cancelled or still runs leaves something else on the host than the last successful one.
      const latestRun = await this.deployRepo.getLatestRun(request.stack, request.host);
      const onHost = latestRun?.status === 'succeeded' ? latestRun : null;
      const changeResult = detectChanges(request.composeContent, resolvedEnv.content, onHost);
      composeHash = changeResult.composeHash;
      envHash = changeResult.envHash;

      if (!changeResult.changed && request.trigger === 'git_push' && !request.forceRecreate) {
        const deployId = await this.deployRepo.startQueuedDeploy({
          stack: request.stack,
          host: request.host,
          commitSha: request.commitSha,
          composeHash,
          envHash,
          status: 'no_change',
          trigger: request.trigger,
          action: request.action,
          forceRecreate: request.forceRecreate,
          postSuccess: request.postSuccess ?? null,
        });
        if (typeof deployId === 'string') return { status: 'queued', logs: PUSH_REPLACED };

        // postSuccess is only set for teardown actions, which never reach the no_change path.
        // This branch exists only for future-proofing if new action types are added.
        if (request.postSuccess === 'removeFromManifest') {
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
          await this.deployRepo.notifyStackChange(request.stack, request.host, {
            deployId,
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
      // detects no_change against this row via getLatestRun.
      composeHash = computeHash(request.composeContent);
      envHash = computeHash(resolvedEnv.content);
    }

    const insertParams = {
      stack: request.stack,
      host: request.host,
      commitSha: request.commitSha,
      composeHash,
      envHash,
      status: (request.autoApproved ? 'in_progress' : 'pending') as DeployStatus,
      trigger: request.trigger,
      action: request.action,
      forceRecreate: request.action === 'deploy' ? request.forceRecreate : false,
      postSuccess: request.postSuccess ?? null,
    };

    // 3. Atomic insert: the partial unique index rejects if an active deploy exists
    const started = request.trigger === 'git_push'
      ? await this.deployRepo.startQueuedDeploy(insertParams)
      : await this.deployRepo.insertDeployIfNoActive(insertParams);
    if (started === 'gone') return { status: 'queued', logs: PUSH_REPLACED };
    // A git push waits for the active deploy. Everything else answers at once, so that the user sees the conflict right away.
    if (started === 'blocked') return this.reportBlockedPush(request);
    if (started === null) return { status: 'failed', logs: await this.describeActiveDeploy(request.stack, request.host) };
    const deployId = started;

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

    if (commit) {
      try {
        request = { ...request, commitSha: await commit() };
        await this.deployRepo.recordRollbackCommit(deployId, request.commitSha).catch((err: unknown) => {
          console.error(`Failed to record commit ${request.commitSha} for deploy ${deployId}:`, err);
          throw err;
        });
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.detach(() => this.finishFailed(request, deployId, errorMsg));
        return { status: 'failed', logs: errorMsg, deployId };
      }
    }
    await this.notifyInProgress(request, deployId);

    // 6. Dispatch to agent. A push waits for the result, because the stacks of one push deploy one after the other on a
    // host. Everything else answers at once: proxies and browsers can send a request again that stays open for minutes.
    if (request.trigger === 'git_push') return this.dispatch(host, request, resolvedEnv, deployId);
    return this.dispatchDetached(host, request, resolvedEnv, deployId);
  }

  /** Deploys waiting pushes: the stacks of one host one after the other, and the hosts at the same time. */
  async startWaiting(stacks: WaitingStack[], hostIsReady: (host: string) => Promise<void> = () => Promise.resolve()): Promise<void> {
    await Promise.all([...new Set(stacks.map(({ host }) => host))].map(async (host) => {
      const onHost = stacks.filter((waiting) => waiting.host === host);
      // These only become Pending, so they need no turn and no host.
      for (const { stack } of onHost.filter(({ autoApproved }) => !autoApproved)) await this.drainQueue(stack, host);
      const inTurn = onHost.filter(({ autoApproved }) => autoApproved);
      if (inTurn.length === 0) return;
      await hostIsReady(host);
      for (const { stack } of inTurn) await this.drainQueue(stack, host);
    }));
  }

  /** Deploys what still waits after a restart. After a power cut a host can need longer to start than the web server, so this waits for it. */
  async resumeWaiting(): Promise<void> {
    await this.startWaiting(await this.deployRepo.getWaitingStacks(), async (name) => {
      await this.untilItWorks(`Waiting pushes for "${name}" cannot start yet`, async () => {
        const host = await this.hostsRepo.findByName(name);
        if (host && !(await this.hostAnswers(host))) throw new Error(hostNotAnsweringMessage(name));
      });
    });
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
      this.detach(() => this.finishFailed(request, deployId, errorMsg));
      return { status: 'failed', logs: errorMsg, deployId };
    }

    return this.dispatchDetached(host, request, resolvedEnv, deployId);
  }

  /** The result reaches the browser through the stack-status channel. */
  private dispatchDetached(host: ManagedHost, request: DeployRequest, env: ResolvedEnv, deployId: number): PipelineResult {
    this.detach(async () => {
      try {
        await this.dispatch(host, request, env, deployId);
      } catch (err) {
        console.error(`Background dispatch crashed for deploy ${deployId} ("${request.stack}" on "${host.name}"):`, err);
        await this.finishFailed(request, deployId, `Background dispatch crashed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return { status: 'in_progress', logs: 'Started', deployId };
  }

  private detach(run: () => Promise<void>): void {
    if (this.runDetached) this.runDetached(run);
    else void run();
  }

  /** Retries until the database takes the result. Otherwise the deploy would stay in progress and block the stack until the web server restarts. */
  private async recordResult(deployId: number, status: DeployStatus, logs: string): Promise<void> {
    try {
      await this.untilItWorks(
        `Failed to record deploy ${deployId} as ${status}`,
        () => this.deployRepo.updateStatus(deployId, status, logs),
        (err) => !(err instanceof DeployRecordMissingError),
      );
    } catch (err) {
      console.error(`Failed to record deploy ${deployId} as ${status}:`, err);
    }
  }

  private async untilItWorks(problem: string, run: () => Promise<void>, isRetryable: (err: unknown) => boolean = () => true): Promise<void> {
    await retry(run, {
      maxAttempts: Infinity,
      isRetryable,
      baseMs: 1_000,
      capMs: 30_000,
      onRetry: (err, attempt, delayMs) => {
        console.error(`${problem} (attempt ${attempt}), trying again in ${delayMs}ms: ${err instanceof Error ? err.message : String(err)}`);
      },
    });
  }

  private async notifyStatus(request: DeployRequest, deployId: number, status: DeployStatus, message?: string): Promise<void> {
    try {
      await this.deployRepo.notifyStackChange(request.stack, request.host, {
        deployId,
        status,
        action: request.action,
        trigger: request.trigger,
        ...(message === undefined ? {} : { message }),
      });
    } catch (err) {
      console.error(`Failed to notify stack change for deploy ${deployId} ("${request.stack}" on "${request.host}"):`, err);
    }
  }

  /** `message` is what the browser shows, when that is shorter than the stored `logs`. */
  private async finishFailed(request: DeployRequest, deployId: number, logs: string, message = logs): Promise<void> {
    await this.recordResult(deployId, 'failed', boundComposeLogs(logs));
    await this.notifyStatus(request, deployId, 'failed', message);
    await this.drainQueue(request.stack, request.host);
  }

  private async notifyInProgress(request: DeployRequest, deployId: number): Promise<void> {
    await this.notifyStatus(request, deployId, 'in_progress');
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

  private async reportBlockedPush(request: DeployRequest): Promise<PipelineResult> {
    const logs = `Stack "${request.stack}" has an active deploy; queued commit ${request.commitSha} for dispatch after it completes`;
    const queued = await this.deployRepo.getQueuedDeploy(request.stack, request.host);
    if (!queued?.deployId) return { status: 'queued', logs };
    await this.notifyStatus(request, queued.deployId, 'queued', logs);
    return { status: 'queued', logs, deployId: queued.deployId };
  }

  /**
   * Starts the git push that waits for this stack, if there is one. It runs after a push, after each deploy that ends and
   * after a restart. The push stays in the queue until its deploy is recorded.
   */
  private async drainQueue(stack: string, host: string): Promise<void> {
    await this.untilItWorks(`[Pipeline] The waiting push for "${stack}" on "${host}" could not start`, async () => {
      const queued = await this.deployRepo.getQueuedDeploy(stack, host);
      if (!queued) return;
      const { request } = queued;
      if (!(await this.isStillManaged(request))) {
        await this.deployRepo.dropQueuedDeploy(request);
        console.info(`[Pipeline] Dropped queued commit ${request.commitSha} for "${stack}" on "${host}": the stack is no longer managed on this host`);
        // Open pages load the history again on this message, and would show the removed row without it.
        await this.deployRepo.notifyStackChange(stack, host).catch((err: unknown) => {
          console.error(`Failed to notify stack change for "${stack}" on "${host}":`, err);
        });
        return;
      }
      try {
        const { status } = await this.execute(request);
        console.info(`[Pipeline] Push deploy of "${stack}" on "${host}" (commit ${request.commitSha}): ${status}`);
      } catch (err) {
        if (!(err instanceof SecretDecryptionError)) throw err;
        await this.failQueuedPush(request, err.message);
      }
    });
  }

  private async isStillManaged({ stack, host }: DeployRequest): Promise<boolean> {
    return await this.stackRepoWriter.hasStackOnHost(stack, host).catch((err: unknown) => {
      console.error(`[Pipeline] Failed to check whether "${stack}" is still on "${host}":`, err);
      return true;
    });
  }

  private async failQueuedPush(request: DeployRequest, reason: string): Promise<void> {
    const { stack, host, commitSha, trigger, action } = request;
    const deployId = await this.deployRepo.startQueuedDeploy({ stack, host, commitSha, composeHash: '', envHash: '', status: 'failed', trigger, action });
    if (typeof deployId === 'string') return;
    await this.recordResult(deployId, 'failed', reason);
    await this.notifyStatus(request, deployId, 'failed', reason);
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

  private followCancel(request: DeployRequest, deployId: number): ComposeRunListener {
    return (event) => {
      if (!runningDeploys.follow(deployId, event)) return;
      // Open pages load the history again on this message, and the history carries the cancel state.
      this.deployRepo.notifyStackChange(request.stack, request.host).catch((err: unknown) => {
        console.error(`Failed to notify stack change for deploy ${deployId} ("${request.stack}" on "${request.host}"):`, err);
      });
    };
  }

  private async dispatch(
    host: ManagedHost,
    request: DeployRequest,
    env: ResolvedEnv,
    deployId: number,
  ): Promise<PipelineResult> {
    let result;
    const live = liveDeploys.start(deployId);
    const followCancel = this.followCancel(request, deployId);
    const onEvent: ComposeRunListener = (event) => {
      live.onEvent(event);
      followCancel(event);
    };
    // Call it before `drainQueue`, which waits for the next deploy. This one would look as if it still runs.
    const endRun = () => {
      live.end();
      runningDeploys.end(deployId);
    };
    try {
      const signer = await this.tokenResolver(host);
      if (!(await this.hostAnswers(host))) throw new Error(hostNotAnsweringMessage(host.name));
      const agent = await this.agentClientFactory(host.agentUrl, signer, host.name);

      live.askAgent();
      switch (request.action) {
        case 'deploy':
          result = await agent.deploy({
            stack: request.stack,
            composeContent: request.composeContent,
            ...(await this.prepareEnv(request, env, deployId)),
            action: 'deploy',
            forceRecreate: request.forceRecreate,
          }, onEvent);
          break;
        case 'teardown':
          result = await agent.teardown(request.stack, onEvent);
          break;
        case 'update':
          result = await agent.update({
            stack: request.stack,
            composeContent: request.composeContent,
            ...(await this.prepareEnv(request, env, deployId)),
          }, onEvent);
          break;
        default: {
          const _exhaustive: never = request;
          throw new Error(`Unknown deploy action: ${(_exhaustive as DeployRequest).action}`);
        }
      }
    } catch (err) {
      const errorMsg = dispatchFailureMessage(err, host.name);
      console.error(`Deploy dispatch failed for stack "${request.stack}" on host "${host.name}":`, err);
      endRun();
      await this.finishFailed(request, deployId, errorMsg);
      return { status: 'failed', logs: errorMsg, deployId };
    }
    endRun();

    // Record result outside try: a DB failure here must not be misattributed to the agent
    const finalStatus = finalStatusOf(result);
    const logs = boundComposeLogs(result.logs);
    await this.recordResult(deployId, finalStatus, logs);

    if (finalStatus === 'failed') {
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
        await this.finishFailed(request, deployId, `Teardown succeeded but manifest delete failed: ${errMsg}`, errMsg);
        return { status: 'failed', logs: errMsg, deployId };
      }
    }

    await this.notifyStatus(request, deployId, finalStatus, finalStatus === 'failed' ? result.logs : undefined);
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

function finalStatusOf(result: AgentDeployResponse): DeployStatus {
  if (result.cancelled) return 'cancelled';
  return result.success ? 'succeeded' : 'failed';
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
