import { z } from 'zod';
import { isAgentUpdateFailureCode, TLS_FAILURE_CODES } from '@homelab-manager/agent/types';
import type { HostCapabilities, ManagedHost } from '@/lib/database/repositories/host-repository';
import { isHostFailureCode, type HostProbeFailureCode } from '@/lib/errors/host-failure-copy';
import type { UpdateFailureCode } from '@/lib/errors/agent-route-failure-copy';

/** The wire schema reads its members from this list: a status it rejects drops the client's whole snapshot. */
export const AGENT_INVENTORY_STATUSES = [
  'online',
  'offline',
  'unreachable',
  'awaiting-enrollment',
  'unknown',
] as const;

/**
 * Live reachability status for an agent:
 * - online: /health answered 200 with a valid agent body.
 * - offline: nothing answered at the network level (timeout, connection refused, DNS).
 * - unreachable: something answered HTTP but not a healthy agent (error status, redirect, non-JSON).
 * - awaiting-enrollment: the agent serves plain HTTP because it holds no certificate yet.
 * - unknown: the host is still 'pending' (never verified) and no probe has named a cause.
 */
export type AgentInventoryStatus = (typeof AGENT_INVENTORY_STATUSES)[number];

export interface AgentInventoryFailure {
  code: HostProbeFailureCode;
  /** Empty when the probe named no detail. */
  message: string;
}

const zUpdateFailureCode = z.custom<UpdateFailureCode>(
  (value) => isHostFailureCode(value) || isAgentUpdateFailureCode(value),
);

/** Also the JSONB stored on the host row, so a change must still read rows an older build wrote. */
export const zAgentUpdateResult = z.union([
  z.object({ healthy: z.literal(true), outcome: z.literal('updated'), version: z.string().optional() }),
  z.object({ healthy: z.literal(true), outcome: z.literal('already_current') }),
  z.object({ healthy: z.literal(false), code: zUpdateFailureCode, message: z.string() }),
]);
export type AgentUpdateResult = z.infer<typeof zAgentUpdateResult>;

function zRunStatus<Result extends z.ZodType>(result: Result) {
  return z.discriminatedUnion('state', [
    z.object({ state: z.literal('running'), at: z.string() }),
    z.object({ state: z.literal('done'), at: z.string(), result }),
    z.object({ state: z.literal('interrupted'), at: z.string() }),
    z.object({ state: z.literal('errored'), at: z.string() }),
  ]);
}

export const zAgentUpdateStatus = zRunStatus(zAgentUpdateResult);
/** `at` is an ISO timestamp: when a running update started, or when it ended. */
export type AgentUpdateStatus = z.infer<typeof zAgentUpdateStatus>;

/** A run the dashboard started on a host and left in the background, as the host row stores it. */
export type StoredRun<Result> =
  | { state: 'running'; at: Date }
  | { state: 'done'; at: Date; result: Result }
  | { state: 'interrupted'; at: Date }
  | { state: 'errored'; at: Date };

export type StoredAgentUpdate = StoredRun<AgentUpdateResult>;

/** The longest update is about 3 minutes (a 30 s trigger, six polls and the digest re-reads, each probe up to 10 s), so a running row older than this belongs to no live update. */
export const AGENT_UPDATE_STALE_AFTER_MS = 10 * 60_000;

/** Also the JSONB stored on the host row, so a change must still read rows an older build wrote. */
export const zTlsEnrollmentResult = z.union([
  z.object({
    ok: z.literal(true),
    agentUrl: z.string(),
    enrolledOverPlainHttp: z.boolean(),
    /** True when the run verified a host that had never been verified, which the row words differently from a rotation. */
    firstVerification: z.boolean(),
  }),
  z.object({ ok: z.literal(false), code: z.enum(TLS_FAILURE_CODES), message: z.string() }),
]);
export type TlsEnrollmentResult = z.infer<typeof zTlsEnrollmentResult>;

export const zTlsEnrollmentStatus = zRunStatus(zTlsEnrollmentResult);
/** `at` is an ISO timestamp: when a running enrollment started, or when it ended. */
export type TlsEnrollmentStatus = z.infer<typeof zTlsEnrollmentStatus>;

export type StoredTlsEnrollment = StoredRun<TlsEnrollmentResult>;

/** The longest enrollment is about 6 minutes (two addresses, three attempts of a 10 s and a 30 s call each, a 30 s restart, then eight polls), so a running row older than this belongs to no live enrollment. */
export const TLS_ENROLLMENT_STALE_AFTER_MS = 15 * 60_000;

/** Names the run that already holds the host. */
export type HostRunRefusalCode = 'update_already_running' | 'enrollment_already_running';

function wireRun<Result>(run: StoredRun<Result> | null, staleAfterMs: number, now: Date) {
  if (run === null) return null;
  const staleAt = run.at.getTime() + staleAfterMs;
  if (run.state === 'running' && staleAt <= now.getTime()) return { state: 'errored' as const, at: new Date(staleAt).toISOString() };
  return { ...run, at: run.at.toISOString() };
}

export interface AgentInventoryEntry {
  id: number;
  name: string;
  agentUrl: string;
  capabilities: HostCapabilities;
  status: AgentInventoryStatus;
  /** True until the host is first verified. A failed probe leaves it true, so `status` alone cannot say it. */
  pending: boolean;
  /** Last version the agent reported, null when it never reported one. */
  version: string | null;
  agentImage: string | null;
  agentImageTag: string | null;
  /** Digest of the image the agent container runs, from the agent's /info. Null when unknown. */
  agentImageDigest: string | null;
  /** True when the last sweep found the running digest different from the manager's own agent image. */
  agentOutOfDate: boolean;
  failure: AgentInventoryFailure | null;
  update: AgentUpdateStatus | null;
  enrollment: TlsEnrollmentStatus | null;
  /** ISO timestamp of the inventory pass that produced this entry. */
  checkedAt: string;
}

/** pg NOTIFY channel the worker fires after each inventory sweep; the server's broadcast service LISTENs on it. */
export const AGENT_INVENTORY_NOTIFY_CHANNEL = 'agent_inventory_change';

export interface AgentInventorySnapshot {
  entries: AgentInventoryEntry[];
  /** ISO timestamp of the most recent sweep reflected in these entries, null when no host has ever been swept. */
  sweptAt: string | null;
}

const FAILURE_STATUS: Record<HostProbeFailureCode, AgentInventoryStatus> = {
  offline: 'offline',
  unreachable: 'unreachable',
  'awaiting-enrollment': 'awaiting-enrollment',
  'agent-unhealthy': 'unreachable',
  'certificate-rejected': 'unreachable',
  health_check_failed: 'offline',
};

function inventoryStatus(host: ManagedHost, failure: HostProbeFailureCode | null): AgentInventoryStatus {
  if (failure !== null) return FAILURE_STATUS[failure];
  if (host.status === 'pending') return 'unknown';
  return host.status === 'healthy' ? 'online' : host.status === 'error' ? 'unreachable' : 'offline';
}

/**
 * Derive one inventory entry from a stored host row alone, no probe. The sweep
 * persists status/agent info into managed_hosts, so the stored row already
 * reflects the last sweep. Its lastSweptAt doubles as the per-host checkedAt.
 */
export function buildStoredAgentInventoryEntry(host: ManagedHost, now: Date = new Date()): AgentInventoryEntry {
  return {
    id: host.id,
    name: host.name,
    agentUrl: host.agentUrl,
    capabilities: host.capabilities ?? {},
    status: inventoryStatus(host, host.failure?.code ?? null),
    pending: host.status === 'pending',
    version: host.agentVersion ?? null,
    agentImage: host.agentImage,
    agentImageTag: host.agentImageTag,
    agentImageDigest: host.agentImageDigest,
    agentOutOfDate: host.agentOutOfDate,
    failure: host.failure === null ? null : { code: host.failure.code, message: host.failure.detail ?? '' },
    update: wireRun(host.agentUpdate, AGENT_UPDATE_STALE_AFTER_MS, now),
    enrollment: wireRun(host.tlsEnrollment, TLS_ENROLLMENT_STALE_AFTER_MS, now),
    // Not updatedAt: every writer to managed_hosts bumps that column (rename,
    // URL edit, key rotation, a single-host health check), so it reports a
    // fresher sweep than actually ran. A host created but not yet swept falls
    // back to updatedAt, which is then its creation time.
    checkedAt: (host.lastSweptAt ?? host.updatedAt).toISOString(),
  };
}

/** Read-only snapshot of every host from stored rows, plus the sweep time implied by the freshest lastSweptAt. */
export function buildAgentInventorySnapshot(hosts: ManagedHost[]): AgentInventorySnapshot {
  const sweptAt = hosts.reduce<Date | null>((max, host) => {
    const at = host.lastSweptAt;
    if (at === null) return max;
    return max === null || at > max ? at : max;
  }, null);

  return {
    entries: hosts.map((host) => buildStoredAgentInventoryEntry(host)),
    sweptAt: sweptAt ? sweptAt.toISOString() : null,
  };
}

export type AgentRowFeedback = {
  severity: 'success' | 'info' | 'warning' | 'error';
  message: string;
};
