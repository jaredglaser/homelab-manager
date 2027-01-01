import type { ManagedHost, HostHealthVerdict, HostRepository, RunsLiveSince, SettledAgentUpdate, SettledRun, SettledTlsEnrollment } from '@/lib/database/repositories/host-repository';
import { toHostListItem, getAgentImage, getAgentImageTag, isOlderRelease } from '@/lib/hosts/host-utils';
import { MissingAgentKeypairError, missingAgentKeypairError } from '@/lib/errors/agent-messages';
import { checkAgentHealth } from '@/lib/services/agent-health-service';
import { TlsProvisionFailure } from '@/lib/services/agent-provisioning-service';
import { isAgentUpdateFailureCode, zAgentRouteErrorBodyFromAnyAgent, zAgentUpdateResponse } from '@homelab-manager/agent/types';
import { probeFailureCode, type HostFailureCode } from '@/lib/errors/host-failure-copy';
import { TaggedServerError, tagUnsavedChange } from '@/lib/errors/tagged-server-error';
import { shownUpdateDetail, type UpdateFailureCode } from '@/lib/errors/agent-route-failure-copy';
import type { HostListItem, HealthCheckOutcome } from '@/lib/hosts/host-utils';
import { resolveAgentImageRelease, type AgentImageRelease } from '@/lib/hosts/agent-image-digest';
import { AgentCertificateUnreadError, agentFetch, isMissingPinError, MAX_AGENT_FAILURE_BODY_BYTES, readAgentReply, readBoundedBody, readPinnedCert, singleLine } from '@/lib/clients/agent-http';
import { carriesAgentIdentity, notAnsweringLogLine, readNotAnsweringFailure } from '@/lib/clients/agent-identity';
import { certificateFingerprint } from '@/lib/crypto/cert-fingerprint';
import { buildStoredAgentInventoryEntry } from '@/lib/hosts/agent-inventory';
import { AGENT_UPDATE_STALE_AFTER_MS, TLS_ENROLLMENT_STALE_AFTER_MS, type AgentInventoryEntry, type AgentUpdateResult, type HostRunRefusalCode, type TlsEnrollmentResult } from '@/lib/hosts/agent-inventory';
import type { JWK } from 'jose';

export type { HostListItem } from '@/lib/hosts/host-utils';
export type { AgentInventoryEntry, AgentInventoryStatus } from '@/lib/hosts/agent-inventory';

export interface KeypairsDep {
  createForHost: (hostName: string) => Promise<{ publicJwk: JWK }>;
  getPublicJwkForHost: (hostName: string) => Promise<JWK | null>;
  getOrCreateForHost: (hostName: string) => Promise<JWK>;
}

export interface AddHostResult {
  host: HostListItem;
  publicJwk?: JWK;
  /** Set when TLS provisioning failed but the keypair was still created and returned. The host stays pending. */
  provisioningError?: string;
}

export type HostOperationResult<Code extends UpdateFailureCode = HostFailureCode> =
  | {
      hostId: number;
      healthy: true;
      version?: string;
      dockerVersion?: string;
      agentImage?: string | null;
      agentImageTag?: string | null;
    }
  | { hostId: number; healthy: false; code: Code; message: string };

export type HealthCheckResult = HostOperationResult;
/** The update itself reports on the host row. `at` orders this answer against the row's own `at`. */
export type UpdateAgentResult = { hostId: number; at: string } & (
  | { healthy: true; outcome: 'started' }
  | { healthy: false; code: HostRunRefusalCode }
);

// The agent puts these words before the Docker error, and the row's own sentence already says them.
const UPDATE_START_FAILED_PREFIX = /^Could not start the agent update: /;

function readUpdateRefusal(response: Response, body: string): { code: UpdateFailureCode; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const refusal = zAgentRouteErrorBodyFromAnyAgent.safeParse(parsed);
  if (refusal.success) {
    const { code, error } = refusal.data;
    return { code: isAgentUpdateFailureCode(code) ? code : 'agent_reported_error', message: singleLine(code === 'update_start_failed' ? error.replace(UPDATE_START_FAILED_PREFIX, '') : error) };
  }
  const isText = response.headers.get('content-type')?.toLowerCase().startsWith('text/plain') ?? false;
  const text = isText ? singleLine(body) : '';
  return { code: 'agent_reported_error', message: text ? `It said: ${text}` : '' };
}

/** A peer that never finishes answering the trigger must not hang the update. */
const UPDATE_TRIGGER_TIMEOUT_MS = 30_000;
const HEALTH_CHECK_DELAYS_MS = [500, 1000, 2000, 4000, 8000, 16000] as const;
// A restarted agent resolves its image lazily and can lose the startup race with socket-proxy.
const IMAGE_DIGEST_RETRY_DELAYS_MS = [1000, 1000, 1000] as const;

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function digestPinnedImageRef(imageRef: string, digest: string): string {
  return `${imageRef.slice(0, imageRef.lastIndexOf(':'))}@${digest}`;
}

export interface HostRepo {
  findById(id: number): Promise<ManagedHost | null>;
  findAll(): Promise<ManagedHost[]>;
  create(input: { name: string; agentUrl: string; capabilities?: { docker?: boolean; zfs?: boolean } }): Promise<ManagedHost>;
  findByName(name: string): Promise<ManagedHost | null>;
  delete(id: number): Promise<void>;
  updateHealth(id: number, verdict: HostHealthVerdict, probedUrl: string): Promise<void>;
  updateLastSweptAt(id: number, at: Date): Promise<void>;
  updateAgentInfo(id: number, fields: { version?: string; image?: string | null; imageTag?: string | null; imageDigest?: string | null; outOfDate?: boolean }): Promise<void>;
  update(id: number, fields: { name?: string; agentUrl?: string; capabilities?: { docker?: boolean; zfs?: boolean } }): Promise<ManagedHost>;
  claimAgentUpdate(id: number, startedAt: Date, liveSince: RunsLiveSince): Promise<boolean>;
  settleAgentUpdate(id: number, startedAt: Date, settled: SettledAgentUpdate, at: Date): Promise<void>;
  claimTlsEnrollment(id: number, startedAt: Date, liveSince: RunsLiveSince): Promise<boolean>;
  settleTlsEnrollment(id: number, startedAt: Date, settled: SettledTlsEnrollment, at: Date): Promise<void>;
}

export interface HostHandlerDeps {
  repo: HostRepo;
}

async function storeReportedAgent(deps: HostHandlerDeps, hostId: number, outcome: HealthCheckOutcome): Promise<void> {
  if (!outcome.healthy || !(outcome.version || outcome.infoSupported)) return;
  // Only an agent that answered /info may clear its image; a 404 leaves the stored value.
  await deps.repo.updateAgentInfo(hostId, {
    version: outcome.version,
    ...(outcome.infoSupported
      ? { image: outcome.agentImage ?? null, imageTag: outcome.agentImageTag ?? null }
      : {}),
  });
}

export async function handleCheckHostHealth(
  deps: HostHandlerDeps & { checkHealth: CheckHealthDep },
  data: { hostId: number },
): Promise<HostOperationResult> {
  const host = await deps.repo.findById(data.hostId);
  if (!host) throw new Error(`Host with id ${data.hostId} not found`);

  let healthResult: HealthCheckOutcome;
  try {
    healthResult = await deps.checkHealth(host.agentUrl, host.name);
  } catch (err) {
    if (!(err instanceof AgentCertificateUnreadError)) throw err;
    // Nothing is stored: the agent was not asked, so its last status stands.
    console.error(`[hosts] The health check of ${host.name} did not run: ${singleLine(err.message)}`);
    return { hostId: host.id, healthy: false, code: 'certificate_unread', message: err.message };
  }

  await deps.repo.updateHealth(host.id, probeVerdict(host, healthResult), host.agentUrl);

  if (!healthResult.healthy) {
    return { hostId: host.id, healthy: false, code: probeFailureCode(healthResult), message: healthResult.error };
  }

  await storeReportedAgent(deps, host.id, healthResult);

  return {
    hostId: host.id,
    healthy: true,
    version: healthResult.version,
    dockerVersion: healthResult.dockerVersion,
    agentImage: healthResult.agentImage,
    agentImageTag: healthResult.agentImageTag,
  };
}

export async function handleRemoveHost(
  deps: HostHandlerDeps,
  data: { hostId: number; expectStatus?: 'pending' },
): Promise<{ success: boolean }> {
  const host = await tagUnsavedChange(`Docker host ${data.hostId}`, () => deps.repo.findById(data.hostId));
  if (!host) throw new TaggedServerError('host_not_found', `Host with id ${data.hostId} not found`);

  // The row just read is the arbiter: a wizard-driven removal must not delete a
  // host whose status flipped after the client's snapshot was taken.
  if (data.expectStatus && host.status !== data.expectStatus) {
    throw new TaggedServerError('host_not_pending', `Host ${host.name} is no longer pending`);
  }

  await tagUnsavedChange(`Docker host ${host.name}`, () => deps.repo.delete(data.hostId));
  return { success: true };
}

/** Rejects with AgentCertificateUnreadError when the pin could not be read, because no health verdict fits an agent that was not asked. */
type CheckHealthDep = (url: string, hostName: string) => Promise<HealthCheckOutcome>;

/** The one health check of the server and the worker. A keypair that cannot be read costs only the version detail. */
export function createCheckHealth(
  readCert: (hostName: string) => Promise<string | null>,
  getSigner?: (hostName: string) => Promise<(() => Promise<string>) | null>,
): CheckHealthDep {
  return async (url, hostName) => {
    const caCertPem = await readPinnedCert(url, () => readCert(hostName));
    return await checkAgentHealth(url, undefined, fetch, getSigner && (async () => {
      const signer = await getSigner(hostName);
      if (!signer) throw missingAgentKeypairError(hostName);
      return await signer();
    }), caCertPem);
  };
}

/** A failed probe leaves a pending host pending: never verified is not the same as an agent that went down. */
function probeVerdict(host: ManagedHost, outcome: HealthCheckOutcome): HostHealthVerdict {
  if (outcome.healthy) return { status: 'healthy', failure: null };
  const failure = { code: probeFailureCode(outcome), detail: outcome.error };
  return host.status === 'pending' ? { status: 'pending', failure } : { status: 'unhealthy', failure };
}

/** A repair changes what the stored cause describes, so the host is probed again at once rather than showing the old explanation until the next sweep. */
async function reprobeAfterRepair(
  deps: HostHandlerDeps & { checkHealth: CheckHealthDep },
  hostId: number,
): Promise<void> {
  try {
    const host = await deps.repo.findById(hostId);
    if (!host) return;
    const outcome = await deps.checkHealth(host.agentUrl, host.name);
    await deps.repo.updateHealth(host.id, probeVerdict(host, outcome), host.agentUrl);
    await storeReportedAgent(deps, host.id, outcome);
  } catch (err) {
    console.error(`[hosts] Health re-check after repairing host ${hostId} failed:`, err instanceof Error ? err.message : err);
  }
}

export async function handleUpdateHost(
  deps: HostHandlerDeps & { checkHealth: CheckHealthDep },
  data: { hostId: number; name?: string; agentUrl?: string },
): Promise<HostListItem> {
  const host = await deps.repo.findById(data.hostId);
  if (!host) throw new Error(`Host with id ${data.hostId} not found`);

  // The host name is the cryptographic identity: it is the agent_keypairs lookup
  // key, the JWT `aud`, and the agent container's AGENT_HOST_NAME. Changing it
  // here would orphan the keypair and mint tokens the running agent rejects, so
  // the name is immutable. Renaming means remove-and-re-add, which also requires
  // updating AGENT_HOST_NAME on the agent and restarting it.
  if (data.name !== undefined && data.name.trim() !== host.name) {
    throw new Error('Host name cannot be changed after enrollment. To rename, remove and re-add the host.');
  }

  const fields: { agentUrl?: string } = {};
  if (data.agentUrl !== undefined) fields.agentUrl = data.agentUrl;

  const updated = await deps.repo.update(data.hostId, fields);
  if (fields.agentUrl !== undefined && fields.agentUrl !== host.agentUrl) await reprobeAfterRepair(deps, host.id);
  return toHostListItem(updated);
}

export async function handleGetHostPublicJwk(
  deps: HostHandlerDeps & {
    keypairs: KeypairsDep;
    /** Pinned certificate lookup. Absent when the caller has no certificate store. */
    getPinnedCert?: (hostName: string) => Promise<string | null>;
  },
  data: { hostId: number },
): Promise<{ publicJwk: JWK; fingerprint: string | null }> {
  const host = await deps.repo.findById(data.hostId);
  if (!host) throw new Error(`Host with id ${data.hostId} not found`);

  const publicJwk = await deps.keypairs.getPublicJwkForHost(host.name);
  if (!publicJwk) {
    throw missingAgentKeypairError(host.name);
  }
  // Derived here rather than stored, so the value cannot drift from the certificate it describes.
  // The agent prints the same value at startup, which is what makes the two comparable.
  let certPem: string | null = null;
  try {
    certPem = (await deps.getPinnedCert?.(host.name)) ?? null;
  } catch (err) {
    console.error(`[hosts] TLS cert lookup failed for ${host.name}:`, err instanceof Error ? err.message : err);
  }
  return { publicJwk, fingerprint: certPem ? certificateFingerprint(certPem) : null };
}

export async function handleRotateHostKeypair(
  deps: HostHandlerDeps & { keypairs: KeypairsDep },
  data: { hostId: number },
): Promise<{ hostId: number; publicJwk: JWK }> {
  const host = await deps.repo.findById(data.hostId);
  if (!host) throw new Error(`Host with id ${data.hostId} not found`);

  const { publicJwk } = await deps.keypairs.createForHost(host.name);
  return { hostId: host.id, publicJwk };
}

/**
 * Create (or reuse) the pending host record and its Ed25519 keypair, and return
 * the public JWK. Called when the Add Host wizard enters the Compose file step,
 * so the generated .env (referenced by the compose) carries the real
 * AGENT_TRUSTED_PUBKEY and the agent boots already trusting the manager.
 * Provisioning is a separate step (handleRotateHostTls) that runs once the
 * operator has deployed the stack and entered the agent URL.
 */
export async function handleCreatePendingHost(
  deps: HostHandlerDeps & { keypairs: KeypairsDep },
  data: { name: string; resumeHostId?: number; capabilities?: { docker?: boolean } },
): Promise<{ host: HostListItem; publicJwk: JWK }> {
  const name = data.name.trim();
  const capabilities = data.capabilities ?? { docker: false };
  const existing = await deps.repo.findByName(name);
  if (existing && existing.status !== 'pending' && existing.id !== data.resumeHostId) {
    throw new TaggedServerError('name_taken', `A host named "${name}" already exists. Choose another name.`, 'name');
  }
  const host = existing ?? (await deps.repo.create({
    name,
    // agent_url is NOT NULL but unknown at this point. The operator enters the
    // URL on the Verify step, which persists it before provisioning runs.
    agentUrl: '',
    capabilities,
  }));

  // Get-or-create: re-entering the wizard must reuse the enrolled keypair. Rotating
  // here would invalidate the AGENT_TRUSTED_PUBKEY the operator already deployed.
  let publicJwk: JWK | null;
  try {
    publicJwk = await deps.keypairs.getPublicJwkForHost(name);
    if (!publicJwk) publicJwk = await deps.keypairs.getOrCreateForHost(name);
  } catch (err) {
    if (!existing) await deps.repo.delete(host.id);
    throw new Error(`Failed to generate agent keypair: ${err instanceof Error ? err.message : err}${existing ? '' : '. Host record cleaned up.'}`);
  }

  // Capability toggles may have changed since creation. Keep the record honest, but
  // only for pending hosts the wizard is still enrolling.
  if (existing && host.status === 'pending'
      && JSON.stringify(host.capabilities ?? {}) !== JSON.stringify(capabilities)) {
    const updated = await deps.repo.update(host.id, { capabilities });
    return { host: toHostListItem(updated), publicJwk };
  }

  return {
    host: toHostListItem(host, existing ? undefined : { agentVersion: null, status: 'pending' }),
    publicJwk,
  };
}

export type HostRunDeps = HostHandlerDeps & {
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Recovery runs on the first live-page connection, so a claim must not wait for it to clear a run this process never started. */
  processStartedAt?: Date;
  runDetached?: (task: () => Promise<void>) => void;
};

const HOST_RUNS = {
  agentUpdate: { what: 'agent update', staleAfterMs: AGENT_UPDATE_STALE_AFTER_MS, refusal: 'update_already_running' },
  tlsEnrollment: { what: 'certificate enrollment', staleAfterMs: TLS_ENROLLMENT_STALE_AFTER_MS, refusal: 'enrollment_already_running' },
} as const satisfies Record<keyof RunsLiveSince, { what: string; staleAfterMs: number; refusal: HostRunRefusalCode }>;

type HostRunKind = keyof typeof HOST_RUNS;
const MAX_CLAIM_ATTEMPTS = 6;
const HOST_RUN_KINDS = ['agentUpdate', 'tlsEnrollment'] as const satisfies readonly HostRunKind[];
type HostRunStart = { at: string; started: true } | { at: string; started: false; code: HostRunRefusalCode };

interface HostRun<Result> {
  kind: HostRunKind;
  claim: (startedAt: Date, liveSince: RunsLiveSince) => Promise<boolean>;
  execute: (host: ManagedHost) => Promise<Result>;
  settle: (startedAt: Date, settled: SettledRun<Result>, at: Date) => Promise<void>;
}

async function startHostRun<Result>(deps: HostRunDeps, hostId: number, run: HostRun<Result>): Promise<HostRunStart> {
  const { what, staleAfterMs } = HOST_RUNS[run.kind];
  const now = deps.now ?? (() => new Date());
  const { name } = await requireHost(deps, hostId);

  const processStartedAt = deps.processStartedAt ?? new Date(performance.timeOrigin);
  const tryClaim = async (): Promise<{ startedAt: Date; refusal?: HostRunRefusalCode } | null> => {
    const startedAt = now();
    const liveSinceFor = (kind: HostRunKind) => new Date(Math.max(startedAt.getTime() - HOST_RUNS[kind].staleAfterMs, processStartedAt.getTime()));
    const liveSince: RunsLiveSince = { agentUpdate: liveSinceFor('agentUpdate'), tlsEnrollment: liveSinceFor('tlsEnrollment') };
    if (await run.claim(startedAt, liveSince)) return { startedAt };
    const held = await requireHost(deps, hostId);
    const holder = HOST_RUN_KINDS.find((kind) => {
      const other = held[kind];
      return other?.state === 'running' && other.at >= liveSince[kind];
    });
    return holder ? { startedAt, refusal: HOST_RUNS[holder].refusal } : null;
  };
  let attempt: Awaited<ReturnType<typeof tryClaim>> = null;
  for (let tries = 0; !attempt && tries < MAX_CLAIM_ATTEMPTS; tries++) attempt = await tryClaim();
  if (!attempt) throw new Error(`Could not claim ${name} for the ${what}: other runs kept starting and ending`);
  const { startedAt, refusal } = attempt;
  const at = startedAt.toISOString();
  if (refusal) return { at, started: false, code: refusal };

  const runDetached = deps.runDetached ?? ((task) => void task());
  runDetached(async () => {
    let settled: SettledRun<Result>;
    try {
      settled = { state: 'done', result: await run.execute(await requireHost(deps, hostId)) };
    } catch (err) {
      console.error(`[hosts] The ${what} on ${name} crashed:`, err);
      settled = { state: 'errored' };
    }
    await settleRun({ sleep: deps.sleep, hostName: name, what, staleAfterMs }, () =>
      run.settle(startedAt, settled, new Date(Math.max(now().getTime(), startedAt.getTime() + 1))),
    );
  });
  return { at, started: true };
}

async function requireHost(deps: HostHandlerDeps, hostId: number): Promise<ManagedHost> {
  const host = await deps.repo.findById(hostId);
  if (!host) throw new Error(`Host with id ${hostId} not found`);
  return host;
}

const SETTLE_RETRY_DELAYS_MS = [1000, 2000, 4000] as const;

async function settleRun(
  run: { sleep?: (ms: number) => Promise<void>; hostName: string; what: 'agent update' | 'certificate enrollment'; staleAfterMs: number },
  settle: () => Promise<void>,
): Promise<void> {
  const sleep = run.sleep ?? sleepMs;
  for (let attempt = 0; ; attempt++) {
    try {
      await settle();
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : err;
      if (attempt >= SETTLE_RETRY_DELAYS_MS.length) {
        console.error(`[hosts] Could not record the end of the ${run.what} on ${run.hostName}, the row reads as stopped after ${run.staleAfterMs / 60_000} minutes:`, message);
        return;
      }
      console.error(`[hosts] Recording the end of the ${run.what} on ${run.hostName} failed, retrying:`, message);
      await sleep(SETTLE_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export type RotateHostTlsResult = { hostId: number; at: string } & (
  | { started: true }
  | { started: false; code: HostRunRefusalCode }
);

export type RotateHostTlsDeps = HostRunDeps & {
  checkHealth: CheckHealthDep;
  provisionTls: (
    hostName: string,
    agentUrl: string,
    options: { allowPlaintextEnrollment: boolean },
  ) => Promise<{ agentUrl: string; enrolledOverPlainHttp?: boolean }>;
};

/** An explicit `agentUrl` re-points the host and is stored only after a successful run, so a bad address cannot clobber a working one. */
export async function handleRotateHostTls(
  deps: RotateHostTlsDeps,
  data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean },
): Promise<RotateHostTlsResult> {
  const start = await startHostRun<TlsEnrollmentResult>(deps, data.hostId, {
    kind: 'tlsEnrollment',
    claim: (startedAt, liveSince) => deps.repo.claimTlsEnrollment(data.hostId, startedAt, liveSince),
    execute: (host) => runTlsEnrollment(deps, host, data),
    settle: (startedAt, settled, endedAt) => deps.repo.settleTlsEnrollment(data.hostId, startedAt, settled, endedAt),
  });
  return { hostId: data.hostId, ...start };
}

async function runTlsEnrollment(
  deps: RotateHostTlsDeps,
  host: ManagedHost,
  data: { agentUrl?: string; acceptPlaintextEnrollment?: boolean },
): Promise<TlsEnrollmentResult> {
  // A host the wizard is still enrolling has no established trust to protect, so it confirms by existing.
  const firstVerification = host.status === 'pending';
  const allowPlaintextEnrollment = firstVerification || data.acceptPlaintextEnrollment === true;
  let provisioned: { agentUrl: string; enrolledOverPlainHttp?: boolean };
  try {
    provisioned = await deps.provisionTls(host.name, data.agentUrl ?? host.agentUrl, { allowPlaintextEnrollment });
  } catch (err) {
    // The manager has no keypair to sign with, which is the one failure that names a control in the UI.
    const code = err instanceof TlsProvisionFailure ? err.code : err instanceof MissingAgentKeypairError ? 'no_keypair' : null;
    if (code === null || !(err instanceof Error)) throw err;
    console.error(`[hosts] The certificate enrollment on ${host.name} failed, ${code}: ${singleLine(err.message)}`);
    return { ok: false, code, message: err.message };
  }
  await deps.repo.update(host.id, { agentUrl: provisioned.agentUrl });
  await reprobeAfterRepair(deps, host.id);
  return {
    ok: true,
    agentUrl: provisioned.agentUrl,
    enrolledOverPlainHttp: provisioned.enrolledOverPlainHttp === true,
    firstVerification,
  };
}

export type UpdateAgentDeps = HostRunDeps & {
  getSigner: (hostname: string) => Promise<() => Promise<string>>;
  checkHealth: CheckHealthDep;
  resolveAgentImageRelease?: (imageRef: string) => Promise<AgentImageRelease>;
  /** Pinned TLS certificate lookup. Without it, https agent URLs refuse to connect. */
  getCaCert?: (hostname: string) => Promise<string | null>;
};

// Scoped to this host's agentUrl. Never touches any other host.
export async function handleUpdateAgent(deps: UpdateAgentDeps, data: { hostId: number }): Promise<UpdateAgentResult> {
  const start = await startHostRun<AgentUpdateResult>(deps, data.hostId, {
    kind: 'agentUpdate',
    claim: (startedAt, liveSince) => deps.repo.claimAgentUpdate(data.hostId, startedAt, liveSince),
    execute: (host) => runLoggedAgentUpdate(deps, host),
    settle: (startedAt, settled, endedAt) => deps.repo.settleAgentUpdate(data.hostId, startedAt, settled, endedAt),
  });
  return start.started
    ? { hostId: data.hostId, at: start.at, healthy: true, outcome: 'started' }
    : { hostId: data.hostId, at: start.at, healthy: false, code: start.code };
}

/** `answer` is an HTTP reply as the log needs it, with the status or an excerpt that `message` leaves out. */
type AgentUpdateOutcome =
  | Extract<AgentUpdateResult, { healthy: true }>
  | (Extract<AgentUpdateResult, { healthy: false }> & { answer?: string });

async function runLoggedAgentUpdate(deps: UpdateAgentDeps, host: ManagedHost): Promise<AgentUpdateResult> {
  const outcome = await runAgentUpdate(deps, host);
  if (outcome.healthy) return outcome;
  const { code, message, answer = message } = outcome;
  console.error(`[hosts] The agent update on ${host.name} failed, ${code}: ${singleLine(answer)}`);
  return { healthy: false, code, message: shownUpdateDetail(code, message) };
}

type FailedUpdateProbe = { healthy: false; code: HostFailureCode; message: string; verdict?: HostHealthVerdict };

/** Decides the cause of every failed health check of an update, before it and after it. */
async function probeForUpdate(deps: UpdateAgentDeps, host: ManagedHost): Promise<Extract<HealthCheckOutcome, { healthy: true }> | FailedUpdateProbe> {
  try {
    const outcome = await deps.checkHealth(host.agentUrl, host.name);
    if (outcome.healthy) return outcome;
    const code = outcome.pinMissing ? 'pin_missing' : probeFailureCode(outcome);
    return { healthy: false, code, message: outcome.error, verdict: probeVerdict(host, outcome) };
  } catch (err) {
    if (!(err instanceof AgentCertificateUnreadError)) throw err;
    return { healthy: false, code: 'certificate_unread', message: err.message };
  }
}

/** Stores what the check found, so the status beside the update's text does not describe an earlier check. */
async function endOnFailedProbe(deps: UpdateAgentDeps, host: ManagedHost, { code, message, verdict }: FailedUpdateProbe): Promise<AgentUpdateOutcome> {
  if (verdict) await deps.repo.updateHealth(host.id, verdict, host.agentUrl);
  return { healthy: false, code, message };
}

function triggerFailureCode(err: unknown): HostFailureCode {
  if (err instanceof AgentCertificateUnreadError) return 'certificate_unread';
  return isMissingPinError(err) ? 'pin_missing' : 'agent_unreachable';
}

async function runAgentUpdate(deps: UpdateAgentDeps, host: ManagedHost): Promise<AgentUpdateOutcome> {
  const preCheck = await probeForUpdate(deps, host);
  if (!preCheck.healthy) return await endOnFailedProbe(deps, host, preCheck);

  const resolveRelease = deps.resolveAgentImageRelease ?? resolveAgentImageRelease;
  const imageRef = getAgentImage();
  let release: AgentImageRelease;
  try {
    release = await resolveRelease(imageRef);
  } catch (err) {
    return { healthy: false, code: 'image_digest_unresolved', message: String(err) };
  }
  // The agent decides by digest alone, so without this a rebuild of unchanged source swaps the container for nothing.
  if (release.sourceHash && preCheck.agentSourceHash === release.sourceHash) {
    await deps.repo.updateAgentInfo(host.id, { outOfDate: false });
    return { healthy: true, outcome: 'already_current' };
  }
  const digest = release.digest;
  const targetImage = digestPinnedImageRef(imageRef, digest);

  let signer: () => Promise<string>;
  try {
    signer = await deps.getSigner(host.name);
  } catch (err) {
    return { healthy: false, code: err instanceof MissingAgentKeypairError ? 'keypair_unavailable' : 'keypair_unread', message: String(err) };
  }

  let jwt: string;
  try {
    jwt = await signer();
  } catch (err) {
    return { healthy: false, code: 'token_signing_failed', message: String(err) };
  }

  let triggerResponse: Response;
  try {
    const agentBaseUrl = host.agentUrl.replace(/\/+$/, '');
    triggerResponse = await agentFetch(`${agentBaseUrl}/agent/update`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetImage }),
      redirect: 'manual',
      signal: AbortSignal.timeout(UPDATE_TRIGGER_TIMEOUT_MS),
    }, { caCertPem: await readPinnedCert(host.agentUrl, async () => (await deps.getCaCert?.(host.name)) ?? null) });
  } catch (err) {
    return { healthy: false, code: triggerFailureCode(err), message: err instanceof Error ? err.message : String(err) };
  }

  if (triggerResponse.type === 'opaqueredirect' || (triggerResponse.status >= 300 && triggerResponse.status < 400)) {
    return { healthy: false, code: 'unexpected_redirect', message: 'Agent URL returned an unexpected redirect' };
  }

  if (triggerResponse.status === 200 || triggerResponse.status === 202) {
    const reply = await readAgentReply(triggerResponse, zAgentUpdateResponse);
    if (!reply.ok) {
      const status = `HTTP ${triggerResponse.status}`;
      const problem = `Could not read the reply to the update request: ${status}: ${reply.problem}`;
      // The update restarts the agent, which can cut this reply off. The checks below still find out which image it runs.
      if (!reply.cut && !carriesAgentIdentity(triggerResponse)) {
        return { healthy: false, code: 'agent_not_answering', message: status, answer: problem };
      }
      console.error(`[hosts] ${host.name}: ${problem}`);
    } else if ('updateAvailable' in reply.data) {
      await deps.repo.updateAgentInfo(host.id, { imageDigest: digest, outOfDate: false });
      return { healthy: true, outcome: 'already_current' };
    }
  } else {
    const notAnswering = await readNotAnsweringFailure(triggerResponse);
    if (notAnswering) {
      return { healthy: false, code: notAnswering.code, message: notAnswering.detail, answer: notAnsweringLogLine(notAnswering, 'the update request') };
    }
    const body = await readBoundedBody(triggerResponse, MAX_AGENT_FAILURE_BODY_BYTES);
    const { code, message } = readUpdateRefusal(triggerResponse, body);
    return { healthy: false, code, message, answer: `HTTP ${triggerResponse.status}: ${message || singleLine(body) || 'empty body'}` };
  }

  return await confirmAgentUpdate(deps, host, {
    currentVersion: preCheck.version,
    // A missing pre-update version only implies an upgrade when /info 404s. Any
    // other cause would make a later version read look like a change that never happened.
    preInfoUnsupported: preCheck.infoSupported === false,
    digest,
  });
}

async function confirmAgentUpdate(
  deps: UpdateAgentDeps,
  host: ManagedHost,
  before: { currentVersion: string | undefined; preInfoUnsupported: boolean; digest: string },
): Promise<AgentUpdateOutcome> {
  const sleep = deps.sleep ?? sleepMs;
  const { currentVersion, preInfoUnsupported, digest } = before;
  let lastResult: Awaited<ReturnType<typeof probeForUpdate>> = { healthy: false, code: 'offline', message: 'Health check not attempted' };
  let newVersion: string | undefined;
  // The helper pulls the new image before stopping the old agent, so on an /info-less host a
  // healthy poll alone proves nothing. A restart is only evidenced by an observed failed poll.
  let sawRestart = false;

  for (const delay of HEALTH_CHECK_DELAYS_MS) {
    await sleep(delay);
    lastResult = await probeForUpdate(deps, host);
    if (!lastResult.healthy) {
      // Without a pin nothing was sent to the agent, so the failure is no sign of a restart.
      if (lastResult.code !== 'pin_missing' && lastResult.code !== 'certificate_unread') sawRestart = true;
      continue;
    }
    if (lastResult.version === undefined) continue;
    if (preInfoUnsupported) {
      if (sawRestart) {
        newVersion = lastResult.version;
        break;
      }
      continue;
    }
    if (currentVersion !== undefined && lastResult.version !== currentVersion) {
      newVersion = lastResult.version;
      break;
    }
  }

  if (!newVersion) {
    if (lastResult.healthy && currentVersion !== undefined && lastResult.version === currentVersion) {
      // An image rebuilt without a version bump keeps the version string, so the digest is what proves the swap happened.
      let runningDigest = lastResult.agentImageDigest;
      for (const delay of IMAGE_DIGEST_RETRY_DELAYS_MS) {
        if (typeof runningDigest === 'string') break;
        await sleep(delay);
        const reread = await probeForUpdate(deps, host);
        if (reread.healthy && reread.version === currentVersion) runningDigest = reread.agentImageDigest;
      }
      if (typeof runningDigest === 'string') {
        if (runningDigest !== digest) {
          return {
            healthy: false,
            code: 'update_interrupted',
            message: 'The agent is still running its previous image, so the update was interrupted before it completed',
          };
        }
        await deps.repo.updateHealth(host.id, { status: 'healthy', failure: null }, host.agentUrl);
        await deps.repo.updateAgentInfo(host.id, { imageDigest: digest, outOfDate: false });
        return { healthy: true, outcome: 'updated' };
      }
      return {
        healthy: false,
        code: 'image_unconfirmed',
        message: 'The agent reports the same version as before and does not report its image, so the update could not be confirmed',
      };
    }
    if (lastResult.healthy && preInfoUnsupported && !sawRestart) {
      return {
        healthy: false,
        code: 'restart_unconfirmed',
        message: 'The agent stayed reachable throughout the update window, so its restart could not be confirmed',
      };
    }
    if (lastResult.healthy) {
      return {
        healthy: false,
        code: 'version_unconfirmed',
        message: 'Agent is reachable but its version could not be read, so the update could not be confirmed',
      };
    }
    // Silence names no cause of its own. Any other last check does.
    const silent = lastResult.code === 'offline' || lastResult.code === 'health_check_failed';
    return await endOnFailedProbe(deps, host, silent ? { ...lastResult, code: 'agent_did_not_restart' } : lastResult);
  }

  await deps.repo.updateHealth(host.id, { status: 'healthy', failure: null }, host.agentUrl);
  await deps.repo.updateAgentInfo(host.id, { version: newVersion, imageDigest: digest, outOfDate: false });
  return { healthy: true, outcome: 'updated', version: newVersion };
}

/** Startup step: an update that started before this process cannot finish in it, so its result is never recorded. */
export async function recoverInterruptedAgentUpdates(
  repo: Pick<HostRepository, 'interruptAgentUpdates'>,
  processStartedAt: Date,
  now: Date = new Date(),
): Promise<void> {
  const ids = await repo.interruptAgentUpdates(processStartedAt, now);
  if (ids.length > 0) console.info(`[Server] Marked ${ids.length} agent update(s) interrupted by the restart`);
}

export async function recoverInterruptedTlsEnrollments(
  repo: Pick<HostRepository, 'interruptTlsEnrollments'>,
  processStartedAt: Date,
  now: Date = new Date(),
): Promise<void> {
  const ids = await repo.interruptTlsEnrollments(processStartedAt, now);
  if (ids.length > 0) console.info(`[Server] Marked ${ids.length} certificate enrollment(s) interrupted by the restart`);
}

export interface AgentsInventoryDeps extends HostHandlerDeps {
  checkHealth: CheckHealthDep;
  resolveAgentImageRelease?: (imageRef: string) => Promise<AgentImageRelease>;
}

// CI republishes the agent on every merge, so a digest alone flags rebuilds of unchanged source. The digest is the fallback for unstamped images.
function agentOutOfDateFor(outcome: HealthCheckOutcome & { healthy: true }, expected: AgentImageRelease): boolean {
  if (expected.sourceHash && outcome.agentSourceHash) return outcome.agentSourceHash !== expected.sourceHash;
  if (outcome.agentImageDigest) return outcome.agentImageDigest !== expected.digest;
  // Agents before 0.3.0 report neither, and a newer one reports neither when it cannot inspect its own container.
  return !!outcome.version && isOlderRelease(outcome.version, getAgentImageTag());
}

/**
 * One sweep over every registered host: probe each agent and persist
 * healthy/unhealthy plus reported agent info exactly like
 * handleCheckHostHealth, except a pending host stays pending on failure
 * (pending means enrollment was never confirmed, which is not the same as an
 * agent that went down) while still recording why. Persistence is best-effort per host: one failing
 * write is logged and never crashes the sweep or skips the other hosts.
 * Runs in the worker on an interval, never on the request path.
 */
export async function handleSweepAgentInventory(
  deps: AgentsInventoryDeps,
  now: Date = new Date(),
): Promise<void> {
  const hosts = await deps.repo.findAll();
  // Resolved concurrently with the probes so a slow registry call cannot delay host health updates.
  const [expectedAgentRelease, probeOutcomes] = await Promise.all([
    deps.resolveAgentImageRelease
      ? deps.resolveAgentImageRelease(getAgentImage()).catch(() => null)
      : Promise.resolve(null),
    Promise.all(
      hosts.map(async (host): Promise<HealthCheckOutcome | undefined> => {
        // A wizard host has no URL until its Verify step, and probing '' would record a bogus cause.
        if (host.agentUrl === '') return undefined;
        try {
          return await deps.checkHealth(host.agentUrl, host.name);
        } catch (err) {
          if (err instanceof AgentCertificateUnreadError) {
            console.error(`[agent-inventory] Host ${host.name} was not checked and keeps its last status: ${singleLine(err.message)}`);
            return undefined;
          }
          return {
            healthy: false,
            reason: 'offline' as const,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    ),
  ]);
  // Without an answer from the registry the stored verdict stays, or the update notice would vanish during its outage.
  // The same goes for a failed label read: digests would flag every rebuild, and a stale hash would hide a real update.
  const comparableRelease = expectedAgentRelease?.sourceHash === undefined ? null : expectedAgentRelease;
  await Promise.all(
    hosts.map(async (host, i) => {
      const outcome = probeOutcomes[i];
      if (!outcome) return;
      try {
        // checkedAt answers "when did the sweep last look at this agent", not "when did its status last change".
        await deps.repo.updateLastSweptAt(host.id, now);
        await deps.repo.updateHealth(host.id, probeVerdict(host, outcome), host.agentUrl);
        if (outcome.healthy && (outcome.version || outcome.infoSupported)) {
          await deps.repo.updateAgentInfo(host.id, {
            version: outcome.version,
            ...(outcome.infoSupported
              ? {
                  image: outcome.agentImage ?? null,
                  imageTag: outcome.agentImageTag ?? null,
                  imageDigest: outcome.agentImageDigest ?? null,
                  ...(comparableRelease && { outOfDate: agentOutOfDateFor(outcome, comparableRelease) }),
                }
              : {}),
          });
        }
      } catch (err) {
        console.error(
          `[agent-inventory] Failed to persist sweep result for host ${host.name}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }),
  );
}

/**
 * Stored inventory snapshot for the listing endpoint. Zero network I/O: reads
 * the rows the worker sweep persists and derives entries from them.
 */
export async function handleListAgentsInventorySnapshot(
  deps: HostHandlerDeps,
): Promise<AgentInventoryEntry[]> {
  const hosts = await deps.repo.findAll();
  return hosts.map((host) => buildStoredAgentInventoryEntry(host));
}
