import type { AgentInventoryEntry, AgentRowFeedback, HostRunRefusalCode, TlsEnrollmentStatus } from '@/lib/hosts/agent-inventory'
import { hostFailureMessage } from '@/lib/errors/host-failure-copy'
import { tlsFailureCopy, tlsFailureMessage } from '@/lib/errors/tls-failure-copy'

export const ENROLLMENT_RUNNING_MESSAGE = 'Enrolling a certificate. This usually takes under a minute.'
export const ENROLLMENT_ALREADY_RUNNING_MESSAGE = 'A certificate is already being enrolled for this host. Wait for it to finish.'
export const ENROLLMENT_START_FAILED_MESSAGE = "Couldn't start the enrollment. Reload the page and try again."
export const ENROLLMENT_INTERRUPTED_MESSAGE =
  'The dashboard restarted while this certificate was being enrolled, so the result was not recorded. Run Rotate TLS again.'
export const ENROLLMENT_ERRORED_MESSAGE = 'The enrollment stopped with an error before its result was known. Run Rotate TLS again.'
export const VERIFY_INTERRUPTED_MESSAGE = 'The dashboard restarted during verification, so the result was not recorded.'
export const VERIFY_ERRORED_MESSAGE = 'The verification stopped with an error before its result was known.'
export const PENDING_HOST_INTERRUPTED_MESSAGE =
  'The dashboard restarted while this host was being verified, so the result was not recorded. Open Finish setup and verify again.'
export const PENDING_HOST_ERRORED_MESSAGE = `${VERIFY_ERRORED_MESSAGE} Open Finish setup and verify again.`
export const RETRY_WITH_ROTATE_TLS = "Use Rotate TLS on this host's row to try again."
export const RETRY_WITH_FINISH_SETUP = 'Open Finish setup to try again.'

export function tlsRotatedMessage(agentUrl: string): string {
  return `TLS certificate rotated for ${agentUrl}. The agent is now serving the new certificate.`
}

export function hostVerifiedMessage(agentUrl: string): string {
  return `Host verified. The agent is served over ${agentUrl}.`
}

export function enrolledOverPlainHttpMessage(agentUrl: string): string {
  return `Certificate enrolled over plain HTTP and accepted on first use. The agent is now served over ${agentUrl}. Compare the fingerprint in this host's keypair dialog with the one the agent prints at startup (docker logs hlm-agent).`
}

export function hostRunRefusalMessage(code: HostRunRefusalCode): string {
  return code === 'enrollment_already_running' ? ENROLLMENT_ALREADY_RUNNING_MESSAGE : hostFailureMessage(code, '')
}

export type EndedTlsEnrollment = Exclude<TlsEnrollmentStatus, { state: 'running' }>

/** What the host's row says about its last enrollment. A half-set-up host has no Rotate TLS, so its retry goes through Finish setup. */
export function enrollmentRowFeedback(status: TlsEnrollmentStatus, host: Pick<AgentInventoryEntry, 'pending'>): AgentRowFeedback {
  if (status.state === 'running') return { severity: 'info', message: ENROLLMENT_RUNNING_MESSAGE }
  if (status.state === 'interrupted') {
    return { severity: 'error', message: host.pending ? PENDING_HOST_INTERRUPTED_MESSAGE : ENROLLMENT_INTERRUPTED_MESSAGE }
  }
  if (status.state === 'errored') {
    return { severity: 'error', message: host.pending ? PENDING_HOST_ERRORED_MESSAGE : ENROLLMENT_ERRORED_MESSAGE }
  }
  const { result } = status
  if (result.ok) {
    if (result.firstVerification) return { severity: 'success', message: hostVerifiedMessage(result.agentUrl) }
    if (result.enrolledOverPlainHttp) return { severity: 'warning', message: enrolledOverPlainHttpMessage(result.agentUrl) }
    return { severity: 'success', message: tlsRotatedMessage(result.agentUrl) }
  }
  const message = tlsFailureMessage(result.code, result.message)
  if (result.code === 'plaintext_confirmation_required') return { severity: 'warning', message }
  if (tlsFailureCopy(result.code).retryUseless) return { severity: 'error', message }
  return { severity: 'error', message: `${message} ${host.pending ? RETRY_WITH_FINISH_SETUP : RETRY_WITH_ROTATE_TLS}` }
}
