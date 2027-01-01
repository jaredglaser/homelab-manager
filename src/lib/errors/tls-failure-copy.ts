import type { TlsFailureCode } from '@homelab-manager/agent/types';

interface FailurePlace {
  /** What the reader can check right there. Null where no address shows, so the retry asks for it instead. */
  address: string | null;
  /** Null where the place names its own button next to the message. */
  retry: string | null;
}

const PLACES = {
  verifiedRow: { address: 'the URL stored for this host', retry: 'use Rotate TLS again' },
  updatedRow: { address: 'the URL stored for this host', retry: 'use Update agent again' },
  halfSetUpRow: { address: null, retry: 'open Finish setup again' },
  dialog: { address: 'the address above', retry: null },
} as const satisfies Record<string, FailurePlace>;

type Fix = (place: FailurePlace) => string;

function thenRetry(steps: string): Fix {
  return ({ retry }) => (retry ? `${steps}, then ${retry}.` : `${steps}.`);
}

function checkAddress(withAddress: (address: string) => string, withoutAddress: string): Fix {
  return (place) => place.address === null
    ? `${withoutAddress}, then ${place.retry} and check the address.`
    : thenRetry(withAddress(place.address))(place);
}

function startOfSentence(words: string): string {
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface TlsFailureCopy {
  /** What went wrong, in the operator's terms. A function takes the raw detail, for copy that names it in the headline. */
  headline: string | ((detail?: string) => string);
  /** The next action, named concretely. */
  fix: string | Fix;
  /** Runbook anchor, when the fix needs more than one line of explanation. */
  docAnchor?: string;
  /** True when running the same operation again cannot change the outcome. */
  retryUseless: boolean;
  /** True when the underlying detail carries the diagnosis, so it is worth showing. */
  includeDetail: boolean;
}

const TLS_RECOVERY_ANCHOR = 'agent-tls-recovery-the-manager-lost-its-pinned-certificate';

export const REMOVE_CERTIFICATE_STEPS = 'If the agent is running, remove its certificate files on the agent host, restart it';

export const CLOCK_WRONG_COPY = {
  headline: (detail?: string) => `This host's clock is ${detail ? `${detail} the app's clock` : 'wrong'}, so its agent refuses the app.`,
  steps: 'Set the clock that is wrong',
};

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
    fix: 'This is a manager-side problem rather than anything to fix on the host. Report it with the detail in this message.',
    retryUseless: true,
    includeDetail: true,
  },
  challenge_expired: {
    headline: 'The enrollment challenge expired before the agent could verify it.',
    fix: ({ retry }) => `${retry ? `${startOfSentence(retry)}. ` : ''}A loaded manager can let the 60 second window lapse.`,
    retryUseless: false,
    includeDetail: false,
  },
  signature_invalid: {
    headline:
      "The agent rejected the manager's request: the AGENT_TRUSTED_PUBKEY in the deployed .env does not match this host's keypair, or AGENT_HOST_NAME does not match the host being verified.",
    fix: thenRetry(
      "Deploy the compose file and .env generated for this host together, or copy the current key from this host's keypair dialog into the .env and restart the agent",
    ),
    retryUseless: true,
    includeDetail: false,
  },
  challenge_reused: {
    headline: 'The agent has already accepted this enrollment request.',
    fix: ({ retry }) => (retry ? `${startOfSentence(retry)} so a fresh challenge is issued.` : ''),
    retryUseless: false,
    includeDetail: false,
  },
  key_generation_failed: CERT_CREATION_FAILED,
  key_write_failed: CERT_CREATION_FAILED,
  cert_sign_failed: CERT_CREATION_FAILED,
  cert_write_failed: CERT_CREATION_FAILED,
  restricted_plain_http: {
    headline: 'The agent is serving plain HTTP with its API restricted until a certificate is enrolled.',
    fix: ({ retry }) => (retry ? `${startOfSentence(retry)}.` : ''),
    retryUseless: false,
    includeDetail: false,
  },
  internal_error: {
    headline: 'The agent hit an internal error.',
    fix: thenRetry('Check the agent logs'),
    retryUseless: false,
    includeDetail: false,
  },
  pin_missing: {
    headline: 'The manager has no pinned certificate for this host, and the enrollment could not be completed.',
    fix: thenRetry(REMOVE_CERTIFICATE_STEPS),
    docAnchor: TLS_RECOVERY_ANCHOR,
    retryUseless: true,
    includeDetail: false,
  },
  cert_unverifiable: {
    headline: 'The agent is serving a certificate the manager cannot verify for this host.',
    fix: thenRetry('The certificate may have been re-issued since this host was enrolled, or its address may no longer match. Remove the certificate files on the agent host, restart it'),
    docAnchor: TLS_RECOVERY_ANCHOR,
    retryUseless: true,
    includeDetail: false,
  },
  agent_unreachable: {
    headline: 'The agent could not be reached.',
    fix: checkAddress((address) => `Check that its container is running and that ${address} is right`, 'Check that its container is running'),
    docAnchor: TLS_RECOVERY_ANCHOR,
    retryUseless: false,
    includeDetail: false,
  },
  plaintext_confirmation_required: {
    headline: 'This agent is serving plain HTTP, so the certificate it presents would be accepted on first use.',
    fix: 'Run Rotate TLS on this host and confirm when asked.',
    retryUseless: true,
    includeDetail: false,
  },
  unexpected_redirect: {
    headline: 'The agent URL redirected the request instead of answering it.',
    fix: checkAddress((address) => `Check that ${address} uses the agent port and that no proxy redirects it`, 'Check that no proxy redirects the request'),
    retryUseless: true,
    includeDetail: false,
  },
  no_cert_returned: {
    headline: 'The agent reported success but returned no certificate.',
    fix: ({ retry }) => (retry ? `${startOfSentence(retry)}, and check the agent logs if it repeats.` : 'Check the agent logs if it repeats.'),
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
    fix: checkAddress((address) => `Check that ${address} points at the agent and that any proxy in front of it is running`, 'Check that any proxy in front of the agent is running'),
    retryUseless: false,
    includeDetail: false,
  },
  clock_wrong: {
    headline: CLOCK_WRONG_COPY.headline,
    fix: thenRetry(CLOCK_WRONG_COPY.steps),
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

export function tlsFailureGuidance(code: TlsFailureCode, detail?: string): TlsFailureGuidance {
  const { docAnchor, retryUseless } = TLS_FAILURE_COPY[code];
  const message = tlsFailureMessage(code, 'dialog', detail);
  return docAnchor ? { message, retryUseless, docAnchor } : { message, retryUseless };
}

export function tlsFailureMessage(code: TlsFailureCode, place: keyof typeof PLACES, detail?: string): string {
  const copy = TLS_FAILURE_COPY[code];
  const headline = typeof copy.headline === 'function' ? copy.headline(detail) : copy.headline;
  // The dialog names its button only below a failure that a retry can fix.
  const where = place === 'dialog' && copy.retryUseless ? { ...PLACES.dialog, retry: 'retry' } : PLACES[place];
  const fix = typeof copy.fix === 'function' ? copy.fix(where) : copy.fix;
  return [headline, fix, copy.includeDetail ? detail : undefined].filter(Boolean).join(' ');
}
