import type { TlsFailureCode } from '@homelab-manager/agent/types';

/** Lowercase, such as "use Rotate TLS again". Null when the place that shows the message says it separately. */
type RetryWords = string | null;

function thenRetry(steps: string): (retry: RetryWords) => string {
  return (retry) => (retry ? `${steps}, then ${retry}.` : `${steps}.`);
}

function startOfSentence(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface TlsFailureCopy {
  /** What went wrong, in the operator's terms. A function takes the raw detail, for copy that names it in the headline. */
  headline: string | ((detail?: string) => string);
  /** The next action, named concretely. */
  fix: string | ((retry: RetryWords) => string);
  /** Runbook anchor, when the fix needs more than one line of explanation. */
  docAnchor?: string;
  /** True when running the same operation again cannot change the outcome. */
  retryUseless: boolean;
  /** True when the underlying detail carries the diagnosis, so it is worth showing. */
  includeDetail: boolean;
}

// One copy for the four ways openssl or the filesystem can fail: the operator's next step is the same.
const CERT_CREATION_FAILED: TlsFailureCopy = {
  headline: 'The agent could not create the certificate.',
  fix: thenRetry('Check the agent logs for the openssl or filesystem error'),
  retryUseless: false,
  includeDetail: true,
};

/**
 * The one place a failure code becomes what the operator reads. Codes stay granular because the code
 * branches on them, and several share a copy when the next step is the same. The service's own message
 * is the diagnostic layer: it reaches the logs, and the flows that have no code mapping.
 */
const TLS_FAILURE_COPY: Record<TlsFailureCode, TlsFailureCopy> = {
  not_configured_for_tls: {
    headline: 'This agent is not configured for TLS, so it cannot serve HTTPS.',
    fix: thenRetry('Set TLS_CERT_PATH and TLS_KEY_PATH on the agent service, restart it'),
    retryUseless: true,
    includeDetail: false,
  },
  invalid_request: {
    headline: 'The agent rejected the enrollment request as malformed.',
    fix: 'This is a manager-side problem rather than anything to fix on the host. Report it with the detail below.',
    retryUseless: true,
    includeDetail: true,
  },
  challenge_expired: {
    headline: 'The enrollment challenge expired before the agent could verify it.',
    fix: (retry) => `${retry ? `${startOfSentence(retry)}. ` : ''}A loaded manager can let the 60 second window lapse.`,
    retryUseless: false,
    includeDetail: false,
  },
  signature_invalid: {
    headline:
      "The agent rejected the manager's request: the AGENT_TRUSTED_PUBKEY in the deployed .env does not match this host's keypair, or AGENT_HOST_NAME does not match the host being verified.",
    fix: thenRetry(
      "Deploy the compose and .env from this wizard session together, or copy the current key from this row's keypair dialog into the .env and restart the agent",
    ),
    retryUseless: true,
    includeDetail: false,
  },
  challenge_reused: {
    headline: 'The agent has already accepted this enrollment request.',
    fix: (retry) => (retry ? `${startOfSentence(retry)} so a fresh challenge is issued.` : ''),
    retryUseless: false,
    includeDetail: false,
  },
  key_generation_failed: CERT_CREATION_FAILED,
  key_write_failed: CERT_CREATION_FAILED,
  cert_sign_failed: CERT_CREATION_FAILED,
  cert_write_failed: CERT_CREATION_FAILED,
  restricted_plain_http: {
    headline: 'The agent is serving plain HTTP with its API restricted until a certificate is enrolled.',
    fix: (retry) => (retry ? `${startOfSentence(retry)}.` : ''),
    retryUseless: false,
    includeDetail: false,
  },
  internal_error: {
    headline: 'The agent hit an internal error.',
    fix: thenRetry('Check the agent logs'),
    retryUseless: false,
    includeDetail: true,
  },
  pin_missing: {
    headline: 'The manager has no pinned certificate for this host, and the enrollment could not be completed.',
    fix: thenRetry('If the agent is running, remove its certificate files on the agent host, restart it'),
    docAnchor: 'agent-tls-recovery-the-manager-lost-it',
    retryUseless: true,
    includeDetail: false,
  },
  cert_unverifiable: {
    headline: 'The agent is serving a certificate the manager cannot verify for this host.',
    fix: thenRetry('The certificate may have been re-issued since this host was enrolled, or the address stored for it may no longer match. Remove the certificate files on the agent host, restart it'),
    docAnchor: 'agent-tls-recovery-the-manager-lost-it',
    retryUseless: true,
    includeDetail: false,
  },
  agent_unreachable: {
    headline: 'The agent could not be reached.',
    fix: thenRetry('Check that its container is running and that the URL stored for this host is right'),
    docAnchor: 'agent-tls-recovery-the-manager-lost-it',
    retryUseless: false,
    includeDetail: false,
  },
  plaintext_confirmation_required: {
    headline: 'This agent is serving plain HTTP, so the certificate it presents would be accepted on first use.',
    fix: 'Run Rotate TLS on this host and confirm when asked.',
    retryUseless: false,
    includeDetail: false,
  },
  unexpected_redirect: {
    headline: 'The agent URL redirected the request instead of answering it.',
    fix: thenRetry('Check that the URL stored for this host uses the right scheme (http or https) and the agent port, and that no proxy redirects it'),
    retryUseless: true,
    includeDetail: false,
  },
  no_cert_returned: {
    headline: 'The agent reported success but returned no certificate.',
    fix: (retry) => (retry ? `${startOfSentence(retry)}, and check the agent logs if it repeats.` : 'Check the agent logs if it repeats.'),
    retryUseless: false,
    includeDetail: false,
  },
  store_failed: {
    headline: 'The certificate was enrolled but the manager could not save it.',
    fix: thenRetry('Check the manager logs and its database'),
    retryUseless: false,
    includeDetail: true,
  },
  restart_unavailable: {
    headline: 'This agent has no Docker capability, so it cannot restart itself.',
    fix: thenRetry('Restart it manually (docker restart hlm-agent on the agent host)'),
    retryUseless: true,
    includeDetail: false,
  },
  poll_timeout: {
    headline: 'The agent did not serve the new certificate over HTTPS in time.',
    fix: thenRetry('Restart it manually (docker restart hlm-agent on the agent host) if it cannot restart itself'),
    retryUseless: false,
    includeDetail: true,
  },
  no_keypair: {
    headline: 'The manager has no keypair for this host, so it cannot sign requests to it.',
    fix: "Rotate the keypair from this host's keypair dialog, or remove and re-add the host.",
    retryUseless: true,
    includeDetail: false,
  },
  unexpected_agent_response: {
    headline: 'The agent answered with an error this manager does not recognise.',
    fix: thenRetry('Check the agent logs and its version'),
    retryUseless: false,
    includeDetail: true,
  },
  agent_not_answering: {
    headline: (detail) => (detail ? `Something other than the agent answered (${detail}).` : 'Something other than the agent answered.'),
    fix: thenRetry('Check that the agent URL points at the agent and that any proxy in front of it is running'),
    retryUseless: false,
    includeDetail: false,
  },
};

export interface TlsFailureGuidance {
  message: string;
  /** True when running the same operation again cannot change the outcome. */
  retryUseless: boolean;
  /** Runbook anchor to link, when the fix needs more explanation than the message carries. */
  docAnchor?: string;
}

/** What the Add Docker host dialog shows. It names its own button below a message that a retry can fix. */
export function tlsFailureGuidance(code: TlsFailureCode, detail?: string): TlsFailureGuidance {
  const { docAnchor, retryUseless } = TLS_FAILURE_COPY[code];
  const message = tlsFailureMessage(code, detail, retryUseless ? 'retry' : null);
  return docAnchor ? { message, retryUseless, docAnchor } : { message, retryUseless };
}

/** The sentence the operator reads. Never names a control: the surface owns which button it offers. */
export function tlsFailureMessage(code: TlsFailureCode, detail: string | undefined, retry: RetryWords): string {
  const copy = TLS_FAILURE_COPY[code];
  const headline = typeof copy.headline === 'function' ? copy.headline(detail) : copy.headline;
  const fix = typeof copy.fix === 'function' ? copy.fix(retry) : copy.fix;
  return [headline, fix, copy.includeDetail ? detail : undefined].filter(Boolean).join(' ');
}
