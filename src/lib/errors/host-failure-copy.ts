import type { AgentNotAnsweringCode } from '@/lib/clients/agent-identity';
import type { AgentHealthFailureReason } from '@/lib/services/agent-health-service';
import { REMOVE_CERTIFICATE_STEPS, tlsFailureMessage } from '@/lib/errors/tls-failure-copy';

/**
 * Why a host health check or agent update failed. The probe's own reasons are promoted as-is so its
 * classification reaches the UI unchanged. An expected failure travels as a code, and only a bug throws.
 */
export type HostFailureCode =
  | AgentHealthFailureReason
  | 'health_check_failed'
  | 'image_digest_unresolved'
  | 'keypair_unavailable'
  | 'keypair_unread'
  | 'token_signing_failed'
  | 'agent_unreachable'
  | 'pin_missing'
  | 'certificate_unread'
  | 'unexpected_redirect'
  | 'agent_reported_error'
  | AgentNotAnsweringCode
  | 'update_interrupted'
  | 'restart_unconfirmed'
  | 'version_unconfirmed'
  | 'image_unconfirmed'
  | 'agent_did_not_restart'
  | 'update_already_running';

/** The codes a host row can carry. The CHECK in migration 061 lists the same members, so a new one needs a migration. */
export const HOST_PROBE_FAILURE_CODES = [
  'offline',
  'unreachable',
  'awaiting-enrollment',
  'agent-unhealthy',
  'certificate-rejected',
  'clock-wrong',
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

export interface FailureActions {
  retry: string;
  /** The button on this row that enrolls a certificate, when the surface has one to name. */
  enrollButton: 'Rotate TLS' | 'Finish setup' | null;
}

export interface HostFailureCopy {
  /** What went wrong, in the operator's terms. A function takes the raw detail, for copy that names it in the headline. */
  headline: string | ((detail?: string) => string);
  /** The next action, named concretely. A function takes the actions, for a code that more than one button or row can show. */
  fix: string | ((actions: FailureActions) => string);
  /** True when the underlying detail carries the diagnosis, so it is worth showing. */
  includeDetail: boolean;
}

const CHECK_ACTIONS: FailureActions = { retry: 'check again', enrollButton: null };

export type UpdatePlace = 'updatedRow' | 'halfSetUpRow';

const UPDATE_ACTIONS: Record<UpdatePlace, FailureActions> = {
  updatedRow: { retry: 'use Update agent again', enrollButton: 'Rotate TLS' },
  halfSetUpRow: { retry: 'use Update agent again', enrollButton: 'Finish setup' },
};

function thenRetry(steps: string): (actions: FailureActions) => string {
  return ({ retry }) => `${steps}, then ${retry}.`;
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
    fix: ({ retry, enrollButton }) =>
      `${enrollButton ? `Use ${enrollButton} to enroll a certificate` : 'Enroll a certificate for this host'}, then ${retry}.`,
    includeDetail: false,
  },
  'agent-unhealthy': {
    headline: 'The agent answered but reports that it is unhealthy, because it cannot reach Docker.',
    fix: thenRetry('Check that the Docker socket or daemon on the agent host is running and mounted into the agent container'),
    includeDetail: false,
  },
  'certificate-rejected': {
    headline: "The manager rejected the agent's TLS certificate: it does not match the pinned one, has expired, or does not cover the host name in the URL.",
    fix: ({ retry, enrollButton }) =>
      `If the URL uses an address the certificate does not cover, change it to a host name the certificate does cover. Otherwise follow the agent TLS recovery steps in the self-hosting guide to enroll a fresh certificate${enrollButton ? ` with ${enrollButton}` : ''}, then ${retry}.`,
    includeDetail: true,
  },
  'clock-wrong': {
    headline: (detail) => `This host's clock is ${detail ? `${detail} the app's clock` : 'wrong'}, so its agent refuses the app.`,
    fix: thenRetry('Set the clock that is wrong'),
    includeDetail: false,
  },
  health_check_failed: {
    headline: 'The host health check did not pass.',
    fix: thenRetry('Check the agent logs'),
    includeDetail: true,
  },
  image_digest_unresolved: {
    headline: 'The manager could not resolve the agent image digest from the registry.',
    fix: 'Check that the manager can reach the image registry, then use Update agent again.',
    includeDetail: false,
  },
  keypair_unavailable: {
    headline: 'The manager has no keypair for this host, so it cannot sign the update request.',
    fix: "Rotate this host's keypair, or remove and re-add the host.",
    includeDetail: false,
  },
  keypair_unread: {
    headline: "The manager could not read this host's keypair from its database.",
    fix: thenRetry('Check the manager logs'),
    includeDetail: false,
  },
  token_signing_failed: {
    headline: 'The manager could not sign the update request.',
    fix: 'Check the manager logs, then use Update agent again.',
    includeDetail: false,
  },
  agent_unreachable: {
    headline: 'The agent answered the health check but not the update request.',
    fix: 'Check the agent logs, then use Update agent again.',
    includeDetail: false,
  },
  pin_missing: {
    headline: 'The manager has no pinned certificate for this host, so it cannot verify the agent.',
    fix: ({ enrollButton }) =>
      `${REMOVE_CERTIFICATE_STEPS}, then ${enrollButton ? `use ${enrollButton}` : 'enroll a certificate for this host'}.`,
    includeDetail: false,
  },
  certificate_unread: {
    headline: "The manager could not read this host's certificate from its database.",
    fix: thenRetry('Check the manager logs'),
    includeDetail: false,
  },
  unexpected_redirect: {
    headline: 'The agent URL returned an unexpected redirect.',
    fix: 'Point this host at the agent directly, with no proxy or redirect in front of it, then use Update agent again.',
    includeDetail: false,
  },
  agent_reported_error: {
    headline: 'The agent refused the update.',
    fix: 'Correct the cause on the agent host, then use Update agent again.',
    includeDetail: true,
  },
  agent_not_answering: {
    headline: (detail) => (detail ? `Something other than the agent answered (${detail}).` : 'Something other than the agent answered.'),
    fix: thenRetry('Check that the agent URL points at the agent and that any proxy in front of it is running'),
    includeDetail: false,
  },
  update_interrupted: {
    headline: 'The agent is still running its previous image, so the update did not complete.',
    fix: 'Restart the agent container on the host, then use Update agent again.',
    includeDetail: false,
  },
  restart_unconfirmed: {
    headline: 'The agent stayed reachable throughout the update window, so its restart could not be confirmed.',
    fix: 'Restart the agent container on the host, then check the agent version.',
    includeDetail: false,
  },
  version_unconfirmed: {
    headline: 'The agent is reachable but reported no version, so the update could not be confirmed.',
    fix: 'Check the agent version on the host, then use Update agent again if it did not change.',
    includeDetail: false,
  },
  image_unconfirmed: {
    headline: 'The agent reports the same version as before and does not report which image it runs, so the update could not be confirmed.',
    fix: 'Check which image the agent container runs on the host, and update it by hand there if it is still the old one.',
    includeDetail: false,
  },
  agent_did_not_restart: {
    headline: 'The agent did not come back after the update.',
    fix: 'Check that the agent container is running on the host, then use Update agent again.',
    includeDetail: false,
  },
  update_already_running: {
    headline: 'An update is already running for this host.',
    fix: 'Wait for it to finish.',
    includeDetail: false,
  },
};

export function showsDetail(copy: HostFailureCopy): boolean {
  return copy.includeDetail || typeof copy.headline === 'function';
}

function shownDetail(copy: HostFailureCopy, detail?: string): string | null {
  return copy.includeDetail && detail ? detail : null;
}

export function isHostFailureCode(value: unknown): value is HostFailureCode {
  return typeof value === 'string' && Object.hasOwn(HOST_FAILURE_COPY, value);
}

export function hostFailureDetail(code: HostFailureCode, detail?: string): string | null {
  return shownDetail(HOST_FAILURE_COPY[code], detail);
}

/** The sentence the operator reads. The caller passes the actions its surface offers. */
export function composeFailureMessage(copy: HostFailureCopy, detail?: string, actions: FailureActions = CHECK_ACTIONS): string {
  const headline = typeof copy.headline === 'function' ? copy.headline(detail) : copy.headline;
  const parts = [headline, typeof copy.fix === 'function' ? copy.fix(actions) : copy.fix];
  const shown = shownDetail(copy, detail);
  if (shown) parts.push(shown);
  return parts.join(' ');
}

export function hostFailureMessage(code: HostFailureCode, detail?: string): string {
  return isHostProbeFailureCode(code) ? composeFailureMessage(HOST_FAILURE_COPY[code], detail) : hostActionFailureMessage(code, detail);
}

/** For a failed action on the host, such as a deploy, where there is no check to repeat. */
export function hostActionFailureMessage(code: HostFailureCode, detail?: string): string {
  return composeFailureMessage(HOST_FAILURE_COPY[code], detail, { ...CHECK_ACTIONS, retry: 'try again' });
}

export function hostUpdateFailureMessage(code: HostFailureCode, place: UpdatePlace, detail?: string): string {
  if (code === 'offline') return tlsFailureMessage('agent_unreachable', place);
  return composeFailureMessage(HOST_FAILURE_COPY[code], hostUpdateShowsDetail(code) ? detail : undefined, UPDATE_ACTIONS[place]);
}

/** After an update, a failed health check hides the detail that would follow its text, because the row already says what to do about it. */
export function hostUpdateShowsDetail(code: HostFailureCode): boolean {
  const copy = HOST_FAILURE_COPY[code];
  return isHostProbeFailureCode(code) ? typeof copy.headline === 'function' : showsDetail(copy);
}
