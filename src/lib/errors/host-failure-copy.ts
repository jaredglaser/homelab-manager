import type { AgentNotAnsweringCode } from '@/lib/clients/agent-identity';
import type { AgentHealthFailureReason } from '@/lib/services/agent-health-service';
import { tlsFailureMessage } from '@/lib/errors/tls-failure-copy';

/**
 * Why a host health check or agent update failed. The probe's own reasons are promoted as-is so its
 * classification reaches the UI unchanged. An expected failure travels as a code, and only a bug throws.
 */
export type HostFailureCode =
  | AgentHealthFailureReason
  | 'health_check_failed'
  | 'image_digest_unresolved'
  | 'keypair_unavailable'
  | 'token_signing_failed'
  | 'agent_unreachable'
  | 'unexpected_redirect'
  | 'agent_reported_error'
  | AgentNotAnsweringCode
  | 'update_interrupted'
  | 'restart_unconfirmed'
  | 'version_unconfirmed'
  | 'image_unconfirmed'
  | 'agent_did_not_restart'
  | 'update_already_running';

/** The codes a host row can carry. The CHECK in migration 045 lists the same members, so a new one needs a migration. */
export const HOST_PROBE_FAILURE_CODES = [
  'offline',
  'unreachable',
  'awaiting-enrollment',
  'agent-unhealthy',
  'certificate-rejected',
  'health_check_failed',
] as const satisfies readonly (AgentHealthFailureReason | 'health_check_failed')[];

/** The probe's detail is raw error text, so it is cut before it is stored and broadcast to every viewer. */
export const MAX_FAILURE_DETAIL_LENGTH = 512;

export type HostProbeFailureCode = (typeof HOST_PROBE_FAILURE_CODES)[number];

export function isHostProbeFailureCode(code: string): code is HostProbeFailureCode {
  return (HOST_PROBE_FAILURE_CODES as readonly string[]).includes(code);
}

export function probeFailureCode(outcome: { reason?: HostProbeFailureCode }): HostProbeFailureCode {
  return outcome.reason ?? 'health_check_failed';
}

export interface HostFailureCopy {
  /** What went wrong, in the operator's terms. A function takes the raw detail, for copy that names it in the headline. */
  headline: string | ((detail?: string) => string);
  /** The next action, named concretely. A function takes the words for trying again, for a code that more than one button can end in. */
  fix: string | ((retry: string) => string);
  /** True when the underlying detail carries the diagnosis, so it is worth showing. */
  includeDetail: boolean;
}

function thenRetry(steps: string): (retry: string) => string {
  return (retry) => `${steps}, then ${retry}.`;
}

/**
 * The one place a host failure code becomes what the operator reads. The service's own message carries
 * the diagnosis, and the codes whose copy already names the cause hide it.
 */
const HOST_FAILURE_COPY: Record<HostFailureCode, HostFailureCopy> = {
  offline: {
    headline: 'The host did not answer the health check.',
    fix: thenRetry('Check that the agent container is running and reachable at the URL stored for this host'),
    includeDetail: true,
  },
  unreachable: {
    headline: 'Something answered at the host URL, but it is not a healthy agent.',
    fix: thenRetry('Check that the URL stored for this host points at the agent'),
    includeDetail: true,
  },
  'awaiting-enrollment': {
    headline: 'The agent is serving plain HTTP because it holds no certificate yet.',
    fix: thenRetry('Enroll a certificate for this host'),
    includeDetail: false,
  },
  'agent-unhealthy': {
    headline: 'The agent answered but reports that it is unhealthy, because it cannot reach Docker.',
    fix: thenRetry('Check that the Docker socket or daemon on the agent host is running and mounted into the agent container'),
    includeDetail: false,
  },
  'certificate-rejected': {
    headline: "The manager rejected the agent's TLS certificate: it does not match the pinned one, has expired, or does not cover the host name in the URL.",
    fix: thenRetry('If the URL uses an address the certificate does not cover, change it to a host name the certificate does cover. Otherwise follow the agent TLS recovery steps in the self-hosting guide to enroll a fresh certificate'),
    includeDetail: true,
  },
  health_check_failed: {
    headline: 'The host health check did not pass.',
    fix: thenRetry('Check the agent logs'),
    includeDetail: true,
  },
  image_digest_unresolved: {
    headline: 'The manager could not resolve the agent image digest from the registry.',
    fix: 'Check that the manager can reach the image registry, then retry the update.',
    includeDetail: false,
  },
  keypair_unavailable: {
    headline: 'The manager has no keypair for this host, so it cannot sign the update request.',
    fix: "Rotate this host's keypair, or remove and re-add the host.",
    includeDetail: false,
  },
  token_signing_failed: {
    headline: 'The manager could not sign the update request.',
    fix: 'Check the manager logs, then retry the update.',
    includeDetail: false,
  },
  agent_unreachable: {
    headline: 'The manager could not reach the agent to start the update.',
    fix: 'Check that the agent container is running and listening on the URL stored for this host, then retry.',
    includeDetail: false,
  },
  unexpected_redirect: {
    headline: 'The agent URL returned an unexpected redirect.',
    fix: 'Point this host at the agent directly, with no proxy or redirect in front of it, then retry.',
    includeDetail: false,
  },
  agent_reported_error: {
    headline: 'The agent refused the update.',
    fix: 'Correct the cause on the agent host, then retry the update.',
    includeDetail: true,
  },
  agent_not_answering: {
    headline: (detail) => (detail ? `Something other than the agent answered (${detail}).` : 'Something other than the agent answered.'),
    fix: 'Check that the agent URL points at the agent and that any proxy in front of it is running, then try again.',
    includeDetail: false,
  },
  update_interrupted: {
    headline: 'The agent is still running its previous image, so the update did not complete.',
    fix: 'Retry the update, and restart the agent container on the host if it repeats.',
    includeDetail: false,
  },
  restart_unconfirmed: {
    headline: 'The agent stayed reachable throughout the update window, so its restart could not be confirmed.',
    fix: 'Restart the agent container on the host, then check the agent version.',
    includeDetail: false,
  },
  version_unconfirmed: {
    headline: 'The agent is reachable but reported no version, so the update could not be confirmed.',
    fix: 'Check the agent version on the host, then retry the update if it did not change.',
    includeDetail: false,
  },
  image_unconfirmed: {
    headline: 'The agent reports the same version as before and does not report which image it runs, so the update could not be confirmed.',
    fix: 'Check which image the agent container runs on the host, and update it by hand there if it is still the old one.',
    includeDetail: false,
  },
  agent_did_not_restart: {
    headline: 'The agent did not come back after the update.',
    fix: 'Check that the agent container is running on the host, then retry the update.',
    includeDetail: false,
  },
  update_already_running: {
    headline: 'An update is already running for this host.',
    fix: 'Wait for it to finish.',
    includeDetail: false,
  },
};

function shownDetail(copy: HostFailureCopy, detail?: string): string | null {
  return copy.includeDetail && detail ? detail : null;
}

export function isHostFailureCode(value: unknown): value is HostFailureCode {
  return typeof value === 'string' && Object.hasOwn(HOST_FAILURE_COPY, value);
}

export function hostFailureDetail(code: HostFailureCode, detail?: string): string | null {
  return shownDetail(HOST_FAILURE_COPY[code], detail);
}

/** The sentence the operator reads. The copy names no control: the caller passes the retry its button offers. */
export function composeFailureMessage(copy: HostFailureCopy, detail?: string, retry = 'check again'): string {
  const headline = typeof copy.headline === 'function' ? copy.headline(detail) : copy.headline;
  const parts = [headline, typeof copy.fix === 'function' ? copy.fix(retry) : copy.fix];
  const shown = shownDetail(copy, detail);
  if (shown) parts.push(shown);
  return parts.join(' ');
}

export function hostFailureMessage(code: HostFailureCode, detail?: string): string {
  return composeFailureMessage(HOST_FAILURE_COPY[code], detail);
}

export type UpdatePlace = 'updatedRow' | 'halfSetUpRow';

/** For a failed health check before an update. The raw detail goes to the server log, not the row. */
export function probeFailureBeforeUpdateMessage(code: HostProbeFailureCode, place: UpdatePlace): string {
  return code === 'offline'
    ? tlsFailureMessage('agent_unreachable', place)
    : composeFailureMessage(HOST_FAILURE_COPY[code], undefined, 'use Update agent again');
}
