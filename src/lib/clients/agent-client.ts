import { z } from 'zod';
import {
  zAgentContainerControlResponse,
  zAgentContainerRestartResponse,
  zAgentInfoResponse,
  zAgentRouteErrorBodyFromAnyAgent,
  zAgentStackCancelResponse,
  zAgentStackComposeResponse,
  zAgentStackInventoryResponse,
  zAgentStackResponse,
  type AgentRouteFailureCode,
  type AgentStackCancelRequest,
  type AgentStackCancelResponse,
  type AgentStackResponse,
  type AgentStackInventoryEntry,
  type AgentStackInventoryError,
  type AgentStackComposeResponse,
} from '@homelab-manager/agent/types';
import type { AgentDeployPayload, AgentDeployResponse, AgentUpdatePayload } from '@/lib/deploy/types';
import { retry } from '@/lib/utils/backoff';
import {
  agentFetch,
  checkAgentBody,
  isCertificateRejectionError,
  isMissingPinError,
  isNoConnectionError,
  isTimeoutError,
  isTlsHandshakeError,
  MAX_AGENT_FAILURE_BODY_BYTES,
  parseJson,
  readAgentReply,
  readBoundedBodyResult,
  singleLine,
  type AgentReply,
} from '@/lib/clients/agent-http';
import { followComposeRun, isEventStream, type ComposeRunListener, type ComposeRunResult } from '@/lib/clients/agent-compose-stream';
import { notAnsweringLogLine, readNotAnsweringFailure, type AgentNotAnsweringCode } from '@/lib/clients/agent-identity';
import { BROKEN_AGENT_ACTION_CONNECTION_MESSAGE, UNREADABLE_AGENT_ACTION_REPLY_MESSAGE, UNREADABLE_AGENT_REPLY_MESSAGE } from '@/lib/errors/agent-messages';

/** For an agent older than 0.4.0, which answers only at the end: its 15-min pull+up budget on /stacks/update, plus 1 min network slack. */
const UPDATE_TIMEOUT_MS = 960_000;
/** Shorter than the silence after which a deploy counts as failed, so that the user can press Cancel again. */
const CANCEL_TIMEOUT_MS = 10_000;

const WHOLE_BODY = Number.POSITIVE_INFINITY;

/** When `docker compose` fails, the agent answers HTTP 500 with the result of the run instead of its usual error body. */
const zFailedStackRun = zAgentStackResponse.extend({ status: z.literal('failed') });

/** The codes the agent sends, plus the one this manager raises when something else answered. */
export type AgentClientFailureCode = AgentRouteFailureCode | AgentNotAnsweringCode;

export class AgentClientError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly agentUrl?: string,
    /** True when the per-attempt timeout fired, so the operation may still be running on the agent. */
    public readonly wasTimeout: boolean = false,
    public readonly code?: AgentClientFailureCode,
    /** The agent could not be reached. On a read, the connection may also have broken before the reply. On an action, this is true only when nothing was sent, so sending it again is safe. */
    public readonly wasUnreachable: boolean = false,
  ) {
    super(message);
    this.name = 'AgentClientError';
  }
}

export interface AgentClientConfig {
  agentUrl: string;
  signer: () => Promise<string>;
  /** Limit for the answer to a request. Default: 300_000 (5 minutes). A deploy, update or teardown has no limit once the agent streams it. */
  timeoutMs?: number;
  /** Start/stop/restart timeout in milliseconds. Default: 60_000 (1 minute). */
  controlTimeoutMs?: number;
  /** Injectable fetch for testing. Defaults to global fetch. */
  fetchFn?: typeof fetch;
  /** Pinned per-host TLS certificate (PEM) for https agent URLs, null for http. Required so an
   *  omitted cert cannot look like an agent outage. */
  caCertPem: string | null;
}

interface AgentRequestInit extends RequestInit {
  headers?: Record<string, string>;
}

interface RequestOptions<T> {
  timeoutMs?: number;
  failedRunContract?: z.ZodType<T>;
  /** Reads the answer of an agent that streams the run. */
  follow?: (response: Response, url: string, closeConnection: () => void) => Promise<T>;
}

export interface AgentHealthResponse {
  status: 'healthy' | 'unhealthy';
  version: string;
}

/**
 * Request body for stack control operations (start, stop, restart).
 * `action` is absent because it maps to the HTTP endpoint path
 * (/stacks/start, /stacks/stop, /stacks/restart), not the request body.
 */
export type StackControlRequest =
  | { stack: string; scope: 'stack' }
  | { stack: string; scope: 'service'; service: string };

/**
 * Thin HTTP client for communicating with the homelab-manager agent.
 * All requests include the bearer token and a timeout via AbortSignal.
 * Adapts the raw agent JSON into the internal AgentDeployResponse / AgentHealthResponse shapes.
 *
 * https agent URLs are fetched through the agent-http wrapper with the host's
 * pinned certificate as trust anchor (self-signed per-host certs).
 *
 * A read is retried up to 3 total attempts with exponential backoff (1s, 2s) after a network error
 * or a 502, 503 or 504. An action is retried only when no connection was made, because it may have
 * run in every other case. A request whose token the agent refused is sent once more with a new one.
 * Nothing is retried after a timeout or a reply that is off its contract.
 */
export class AgentClient {
  private readonly agentUrl: string;
  private readonly signer: () => Promise<string>;
  private readonly timeoutMs: number;
  private readonly controlTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly caCertPem: string | null;

  constructor(config: AgentClientConfig) {
    // Strip trailing slash
    this.agentUrl = config.agentUrl.replace(/\/$/, '');
    this.signer = config.signer;
    this.timeoutMs = config.timeoutMs ?? 300_000;
    this.controlTimeoutMs = config.controlTimeoutMs ?? 60_000;
    this.fetchFn = config.fetchFn ?? fetch;
    this.caCertPem = config.caCertPem;
  }

  async deploy(payload: AgentDeployPayload, onEvent?: ComposeRunListener): Promise<AgentDeployResponse> {
    const raw = await this.followStack('/stacks/deploy', payload, { onEvent });
    return adaptDeployResponse(raw);
  }

  async update(payload: AgentUpdatePayload, onEvent?: ComposeRunListener): Promise<AgentDeployResponse> {
    let raw: ComposeRunResult;
    try {
      raw = await this.followStack('/stacks/update', payload, { timeoutMs: UPDATE_TIMEOUT_MS, onEvent });
    } catch (err) {
      if (err instanceof AgentClientError && err.statusCode === 404 && err.code === undefined) {
        const host = safeHost(this.agentUrl);
        throw new AgentClientError(
          `Agent on ${host} does not support image updates. Update the agent container and retry.`,
          err.statusCode,
          err.agentUrl,
          err.wasTimeout,
        );
      }
      throw err;
    }
    return adaptDeployResponse(raw);
  }

  async teardown(stack: string, onEvent?: ComposeRunListener): Promise<AgentDeployResponse> {
    const raw = await this.followStack('/stacks/teardown', { stack }, { onEvent });
    return adaptDeployResponse(raw);
  }

  /** Asking twice is harmless, and the agent names the run in the `start` event. */
  async cancel(request: AgentStackCancelRequest): Promise<AgentStackCancelResponse> {
    return await this.postJson('/stacks/cancel', zAgentStackCancelResponse, request, { timeoutMs: CANCEL_TIMEOUT_MS });
  }

  async restart(req: StackControlRequest): Promise<AgentDeployResponse> {
    const raw = await this.postStack('/stacks/restart', req, this.controlTimeoutMs);
    return adaptDeployResponse(raw);
  }

  async start(req: StackControlRequest): Promise<AgentDeployResponse> {
    const raw = await this.postStack('/stacks/start', req, this.controlTimeoutMs);
    return adaptDeployResponse(raw);
  }

  async stop(req: StackControlRequest): Promise<AgentDeployResponse> {
    const raw = await this.postStack('/stacks/stop', req, this.controlTimeoutMs);
    return adaptDeployResponse(raw);
  }

  async startContainer(containerId: string): Promise<void> {
    await this.postJson(`/containers/${containerId}/start`, zAgentContainerControlResponse, {}, { timeoutMs: this.controlTimeoutMs });
  }

  async stopContainer(containerId: string): Promise<void> {
    await this.postJson(`/containers/${containerId}/stop`, zAgentContainerControlResponse, {}, { timeoutMs: this.controlTimeoutMs });
  }

  async restartContainer(containerId: string): Promise<void> {
    await this.postJson(`/containers/${containerId}/restart`, zAgentContainerRestartResponse, {}, { timeoutMs: this.controlTimeoutMs });
  }

  async getStackInventory(signal?: AbortSignal): Promise<{ stacks: AgentStackInventoryEntry[]; errors: AgentStackInventoryError[] }> {
    const raw = await this.getJson('/stacks/inventory', zAgentStackInventoryResponse, signal);
    return { stacks: raw.stacks, errors: raw.errors ?? [] };
  }

  async getStackCompose(stack: string): Promise<AgentStackComposeResponse> {
    return this.getJson(`/stacks/compose?stack=${encodeURIComponent(stack)}`, zAgentStackComposeResponse);
  }

  async health(): Promise<AgentHealthResponse> {
    // /health is liveness-only (no version field); the authenticated /info
    // endpoint carries the agent version, and this client always has a signer.
    const raw = await this.getJson('/info', zAgentInfoResponse);
    return { status: raw.status, version: raw.agentVersion };
  }

  private async postJson<T>(path: string, contract: z.ZodType<T>, body: unknown, options?: RequestOptions<T>): Promise<T> {
    return this.request(path, contract, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(options?.follow ? { Accept: 'text/event-stream' } : {}) },
      body: JSON.stringify(body),
    }, options);
  }

  private async postStack(path: string, body: unknown, timeoutMs?: number): Promise<AgentStackResponse> {
    return await this.postJson(path, zAgentStackResponse, body, { timeoutMs, failedRunContract: zFailedStackRun });
  }

  /** `timeoutMs` holds until the agent starts to answer, and to the end for an agent older than 0.4.0, which does not stream. */
  private async followStack(path: string, body: unknown, { timeoutMs, onEvent }: { timeoutMs?: number; onEvent?: ComposeRunListener } = {}): Promise<ComposeRunResult> {
    const contract: z.ZodType<ComposeRunResult> = zAgentStackResponse;
    return await this.postJson(path, contract, body, {
      timeoutMs,
      failedRunContract: zFailedStackRun,
      follow: (response, url, closeConnection) => followStackRun(response, url, closeConnection, onEvent),
    });
  }

  private async getJson<T>(path: string, contract: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    return this.request(path, contract, { method: 'GET', signal });
  }

  private static isRetryable(err: unknown, method: string | undefined): boolean {
    if (!(err instanceof AgentClientError) || err.wasTimeout) return false;
    if (method !== 'GET') return err.wasUnreachable;
    return err.statusCode === undefined || err.statusCode === 502 || err.statusCode === 503 || err.statusCode === 504;
  }

  private async request<T>(path: string, contract: z.ZodType<T>, init: AgentRequestInit, options: RequestOptions<T> = {}): Promise<T> {
    const MAX_RETRIES = 2; // maxAttempts - 1
    const url = `${this.agentUrl}${path}`;
    const attempt = () => this.attempt(url, contract, init, options);
    // A token can expire while a slow connection is still being made. The agent checks it before it runs anything, so sending an action again is safe.
    const attemptWithValidToken = () => attempt().catch((err: unknown) => {
      if (isRefusedToken(err)) return attempt();
      throw err;
    });
    return retry(attemptWithValidToken, {
      maxAttempts: MAX_RETRIES + 1,
      baseMs: 1000,
      maxExponent: 2,
      isRetryable: (err) => AgentClient.isRetryable(err, init.method),
      signal: init.signal ?? undefined,
      onRetry: (err, attempt, delayMs) => {
        if (init.signal?.aborted) return;
        const cause = err instanceof AgentClientError
          ? [err.statusCode ?? 'network error', err.code].filter((part) => part !== undefined).join(' ')
          : 'unknown';
        console.info(
          `[AgentClient] Retry ${attempt}/${MAX_RETRIES} for ${path} after ${cause}, waiting ${delayMs}ms`,
        );
      },
    });
  }

  private async attempt<T>(url: string, contract: z.ZodType<T>, init: AgentRequestInit, { timeoutMs, failedRunContract, follow }: RequestOptions<T>): Promise<T> {
    // The token lives 30 seconds and a failed connection can take longer than that, so every attempt gets a new one.
    const jwt = await this.signer();
    const timeout = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    const connection = new AbortController();
    const endInTime = () => connection.abort(timeout.reason);
    timeout.addEventListener('abort', endInTime, { once: true });
    let response: Response;
    try {
      response = await agentFetch(url, {
        ...init,
        headers: { ...init.headers, Authorization: `Bearer ${jwt}` },
        // Without this, Bun ends a request after about 6 minutes without an answer, and the agent sends nothing while it pulls images.
        timeout: false,
        signal: init.signal ? AbortSignal.any([init.signal, connection.signal]) : connection.signal,
        redirect: 'manual',
      }, { caCertPem: this.caCertPem }, this.fetchFn);
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      const wasTimeout = isTimeoutError(err);
      const lostConnection = !wasTimeout && !isMissingPinError(err) && !isCertificateRejectionError(err) && !isTlsHandshakeError(err);
      if (init.method !== 'GET' && (wasTimeout || (lostConnection && !isNoConnectionError(err)))) {
        console.error(`[AgentClient] The connection broke before the reply to ${init.method} ${url}: ${cause}`);
        throw new AgentClientError(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE, undefined, url, wasTimeout);
      }
      throw new AgentClientError(`Agent request failed: ${cause}`, undefined, url, wasTimeout, undefined, lostConnection);
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new AgentClientError('Agent URL returned an unexpected redirect', response.status, url, false);
    }

    if (!response.ok) {
      const notAnswering = await readNotAnsweringFailure(response);
      if (notAnswering) {
        console.error(`[AgentClient] ${notAnsweringLogLine(notAnswering, url)}`);
        throw new AgentClientError(notAnswering.message, response.status, url, notAnswering.bodyReadFailure === 'timeout', notAnswering.code);
      }
      const failedRun = response.status >= 500 ? failedRunContract : undefined;
      const { text: raw, failure: readFailure } = await readBoundedBodyResult(response, failedRun ? WHOLE_BODY : MAX_AGENT_FAILURE_BODY_BYTES);
      const failure = readAgentFailure(raw);
      if (failedRun && !failure.onContract) {
        const run = checkAgentBody(raw, failedRun);
        return acceptReply(readFailure && !run.ok ? { ...run, problem: 'the body did not arrive whole' } : run, response, init, url);
      }
      throw new AgentClientError(
        `Agent returned ${response.status}: ${failure.message}`,
        response.status,
        url,
        false,
        failure.code,
      );
    }

    if (follow && isEventStream(response)) {
      timeout.removeEventListener('abort', endInTime);
      return await follow(response, url, () => connection.abort());
    }
    return acceptReply(await readAgentReply(response, contract), response, init, url);
  }
}

async function followStackRun(response: Response, url: string, closeConnection: () => void, onEvent?: ComposeRunListener): Promise<ComposeRunResult> {
  const reply = response.body ? await followComposeRun(response.body, closeConnection, onEvent) : { ok: false as const, lost: 'the answer has no body' };
  closeConnection();
  if (!('lost' in reply)) return acceptReply(reply, response, { method: 'POST' }, url);
  console.error(`[AgentClient] The connection broke before the result of POST ${url}: ${reply.lost}`);
  throw new AgentClientError(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE, undefined, url);
}

function acceptReply<T>(reply: AgentReply<T>, response: Response, init: RequestInit, url: string): T {
  if (reply.ok) return reply.data;
  console.error(`[AgentClient] Could not read the reply to ${init.method} ${url} (HTTP ${response.status}): ${reply.problem}`);
  throw new AgentClientError(
    init.method === 'GET' ? UNREADABLE_AGENT_REPLY_MESSAGE : UNREADABLE_AGENT_ACTION_REPLY_MESSAGE,
    response.status,
    url,
    reply.timedOut,
  );
}

function isRefusedToken(err: unknown): boolean {
  return err instanceof AgentClientError && err.statusCode === 401 && err.code === undefined;
}

function safeHost(agentUrl: string): string {
  try {
    return new URL(agentUrl).host;
  } catch {
    return agentUrl;
  }
}

/** Reads a failure body against the agent's error contract; anything off-contract is shown as the text that arrived. */
function readAgentFailure(raw: string): { onContract: boolean; message: string; code?: AgentRouteFailureCode } {
  const body = zAgentRouteErrorBodyFromAnyAgent.safeParse(parseJson(raw));
  if (!body.success) return { onContract: false, message: singleLine(raw) };
  const error = singleLine(body.data.error);
  const detail = body.data.detail === undefined ? '' : singleLine(body.data.detail);
  return { onContract: true, message: detail ? `${error}: ${detail}` : error, code: body.data.code };
}

/** Map the agent's raw `{ status, stdout, stderr }` to internal `{ success, logs }`. */
function adaptDeployResponse(raw: ComposeRunResult): AgentDeployResponse {
  const success = raw.status === 'success';
  const output = [raw.stdout, raw.stderr].filter(Boolean).join('\n');
  const logs = success || output.trim() !== '' ? output : silentFailureLogs(raw.exitCode);
  return { success, logs, ...(raw.cancelled ? { cancelled: true } : {}), ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}) };
}

function silentFailureLogs(exitCode: number | null | undefined): string {
  if (exitCode === undefined) return 'docker compose failed with no output';
  if (exitCode === null) return 'docker compose was killed and never reported an exit code';
  return `docker compose exited with code ${exitCode}`;
}
