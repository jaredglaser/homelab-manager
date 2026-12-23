import { describe, it, expect } from 'bun:test';
import { TLS_FAILURE_CODES } from '@homelab-manager/agent/types';
import { tlsFailureGuidance, tlsFailureMessage } from '../tls-failure-copy';

const TEXTS: Record<(typeof TLS_FAILURE_CODES)[number], [row: string, dialog: string]> = {
  not_configured_for_tls: [
    'This agent is not configured for TLS, so it cannot serve HTTPS. Set TLS_CERT_PATH and TLS_KEY_PATH on the agent service, restart it, then use Rotate TLS again.',
    'This agent is not configured for TLS, so it cannot serve HTTPS. Set TLS_CERT_PATH and TLS_KEY_PATH on the agent service, restart it, then retry.',
  ],
  invalid_request: [
    'The agent rejected the enrollment request as malformed. This is a manager-side problem rather than anything to fix on the host. Report it with the detail below.',
    'The agent rejected the enrollment request as malformed. This is a manager-side problem rather than anything to fix on the host. Report it with the detail below.',
  ],
  challenge_expired: [
    'The enrollment challenge expired before the agent could verify it. Use Rotate TLS again. A loaded manager can let the 60 second window lapse.',
    'The enrollment challenge expired before the agent could verify it. A loaded manager can let the 60 second window lapse.',
  ],
  signature_invalid: [
    "The agent rejected the manager's request: the AGENT_TRUSTED_PUBKEY in the deployed .env does not match this host's keypair, or AGENT_HOST_NAME does not match the host being verified. Deploy the compose and .env from this wizard session together, or copy the current key from this row's keypair dialog into the .env and restart the agent, then use Rotate TLS again.",
    "The agent rejected the manager's request: the AGENT_TRUSTED_PUBKEY in the deployed .env does not match this host's keypair, or AGENT_HOST_NAME does not match the host being verified. Deploy the compose and .env from this wizard session together, or copy the current key from this row's keypair dialog into the .env and restart the agent, then retry.",
  ],
  challenge_reused: [
    'The agent has already accepted this enrollment request. Use Rotate TLS again so a fresh challenge is issued.',
    'The agent has already accepted this enrollment request.',
  ],
  key_generation_failed: [
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error, then use Rotate TLS again.',
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error.',
  ],
  key_write_failed: [
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error, then use Rotate TLS again.',
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error.',
  ],
  cert_sign_failed: [
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error, then use Rotate TLS again.',
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error.',
  ],
  cert_write_failed: [
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error, then use Rotate TLS again.',
    'The agent could not create the certificate. Check the agent logs for the openssl or filesystem error.',
  ],
  restricted_plain_http: [
    'The agent is serving plain HTTP with its API restricted until a certificate is enrolled. Use Rotate TLS again.',
    'The agent is serving plain HTTP with its API restricted until a certificate is enrolled.',
  ],
  internal_error: [
    'The agent hit an internal error. Check the agent logs, then use Rotate TLS again.',
    'The agent hit an internal error. Check the agent logs.',
  ],
  pin_missing: [
    'The manager has no pinned certificate for this host, and the enrollment could not be completed. If the agent is running, remove its certificate files on the agent host, restart it, then use Rotate TLS again.',
    'The manager has no pinned certificate for this host, and the enrollment could not be completed. If the agent is running, remove its certificate files on the agent host, restart it, then retry.',
  ],
  cert_unverifiable: [
    'The agent is serving a certificate the manager cannot verify for this host. The certificate may have been re-issued since this host was enrolled, or the address stored for it may no longer match. Remove the certificate files on the agent host, restart it, then use Rotate TLS again.',
    'The agent is serving a certificate the manager cannot verify for this host. The certificate may have been re-issued since this host was enrolled, or the address stored for it may no longer match. Remove the certificate files on the agent host, restart it, then retry.',
  ],
  agent_unreachable: [
    'The agent could not be reached. Check that its container is running and that the URL stored for this host is right, then use Rotate TLS again.',
    'The agent could not be reached. Check that its container is running and that the URL stored for this host is right.',
  ],
  plaintext_confirmation_required: [
    'This agent is serving plain HTTP, so the certificate it presents would be accepted on first use. Run Rotate TLS on this host and confirm when asked.',
    'This agent is serving plain HTTP, so the certificate it presents would be accepted on first use. Run Rotate TLS on this host and confirm when asked.',
  ],
  no_cert_returned: [
    'The agent reported success but returned no certificate. Use Rotate TLS again, and check the agent logs if it repeats.',
    'The agent reported success but returned no certificate. Check the agent logs if it repeats.',
  ],
  store_failed: [
    'The certificate was enrolled but the manager could not save it. Check the manager logs and its database, then use Rotate TLS again.',
    'The certificate was enrolled but the manager could not save it. Check the manager logs and its database.',
  ],
  restart_unavailable: [
    'This agent has no Docker capability, so it cannot restart itself. Restart it manually (docker restart hlm-agent on the agent host), then use Rotate TLS again.',
    'This agent has no Docker capability, so it cannot restart itself. Restart it manually (docker restart hlm-agent on the agent host), then retry.',
  ],
  poll_timeout: [
    'The agent did not serve the new certificate over HTTPS in time. Restart it manually (docker restart hlm-agent on the agent host) if it cannot restart itself, then use Rotate TLS again.',
    'The agent did not serve the new certificate over HTTPS in time. Restart it manually (docker restart hlm-agent on the agent host) if it cannot restart itself.',
  ],
  no_keypair: [
    "The manager has no keypair for this host, so it cannot sign requests to it. Rotate the keypair from this host's keypair dialog, or remove and re-add the host.",
    "The manager has no keypair for this host, so it cannot sign requests to it. Rotate the keypair from this host's keypair dialog, or remove and re-add the host.",
  ],
  unexpected_agent_response: [
    'The agent answered with an error this manager does not recognise. Check the agent logs and its version, then use Rotate TLS again.',
    'The agent answered with an error this manager does not recognise. Check the agent logs and its version.',
  ],
  agent_not_answering: [
    'Something other than the agent answered. Check that the agent URL points at the agent and that any proxy in front of it is running, then use Rotate TLS again.',
    'Something other than the agent answered. Check that the agent URL points at the agent and that any proxy in front of it is running.',
  ],
  unexpected_redirect: [
    'The agent URL redirected the request instead of answering it. Check that the URL stored for this host uses the right scheme (http or https) and the agent port, and that no proxy redirects it, then use Rotate TLS again.',
    'The agent URL redirected the request instead of answering it. Check that the URL stored for this host uses the right scheme (http or https) and the agent port, and that no proxy redirects it, then retry.',
  ],
};

describe('tlsFailureMessage', () => {
  const ROW = 'use Rotate TLS again';

  it('says how to retry once: in the row by its control, and in the dialog only where its Re-run provisioning line does not show', () => {
    const texts = Object.fromEntries(
      TLS_FAILURE_CODES.map((code) => [code, [tlsFailureMessage(code, undefined, ROW), tlsFailureGuidance(code).message]]),
    );
    expect(texts).toEqual(TEXTS);
  });

  it('flags which failures retrying cannot fix, for the surface to act on', () => {
    const retryUseless = [
      'pin_missing',
      'cert_unverifiable',
      'not_configured_for_tls',
      'signature_invalid',
      'no_keypair',
      'restart_unavailable',
      'invalid_request',
    ] as const;
    for (const code of retryUseless) {
      expect(tlsFailureGuidance(code).retryUseless).toBe(true);
    }
    expect(tlsFailureGuidance('poll_timeout').retryUseless).toBe(false);
  });

  it('carries the runbook anchor only where the message cannot carry the whole fix', () => {
    expect(tlsFailureGuidance('pin_missing').docAnchor).toBe('agent-tls-recovery-the-manager-lost-it');
    expect(tlsFailureGuidance('cert_unverifiable').docAnchor).toBe('agent-tls-recovery-the-manager-lost-it');
    // An unreachable agent may be one that already enrolled and now serves HTTPS only.
    expect(tlsFailureGuidance('agent_unreachable').docAnchor).toBe('agent-tls-recovery-the-manager-lost-it');
    expect(tlsFailureGuidance('poll_timeout').docAnchor).toBeUndefined();
  });

  it('appends the detail only where it carries the diagnosis', () => {
    expect(tlsFailureMessage('unexpected_agent_response', 'the agent said no', ROW)).toContain('the agent said no');
    expect(tlsFailureMessage('no_keypair', 'internal detail', ROW)).not.toContain('internal detail');
  });

  it('names the status of an answer that did not come from the agent', () => {
    expect(tlsFailureMessage('agent_not_answering', 'HTTP 502', null)).toStartWith('Something other than the agent answered (HTTP 502). ');
  });
});
