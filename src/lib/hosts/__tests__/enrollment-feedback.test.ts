import { describe, it, expect } from 'bun:test'
import { TLS_FAILURE_CODES } from '@homelab-manager/agent/types'
import type { TlsEnrollmentStatus } from '@/lib/hosts/agent-inventory'
import { hostFailureMessage } from '@/lib/errors/host-failure-copy'
import { tlsFailureCopy, tlsFailureMessage } from '@/lib/errors/tls-failure-copy'
import {
  ENROLLMENT_ALREADY_RUNNING_MESSAGE,
  ENROLLMENT_ERRORED_MESSAGE,
  ENROLLMENT_INTERRUPTED_MESSAGE,
  ENROLLMENT_RUNNING_MESSAGE,
  ENROLLMENT_START_FAILED_MESSAGE,
  PENDING_HOST_ERRORED_MESSAGE,
  PENDING_HOST_INTERRUPTED_MESSAGE,
  RETRY_WITH_FINISH_SETUP,
  RETRY_WITH_ROTATE_TLS,
  VERIFY_ERRORED_MESSAGE,
  VERIFY_INTERRUPTED_MESSAGE,
  enrolledOverPlainHttpMessage,
  enrollmentRowFeedback,
  hostRunRefusalMessage,
  hostVerifiedMessage,
  tlsRotatedMessage,
} from '../enrollment-feedback'

const AT = '2026-12-16T10:00:00.000Z'
const VERIFIED = { pending: false }
const HALF_SET_UP = { pending: true }

function done(result: Extract<TlsEnrollmentStatus, { state: 'done' }>['result']): TlsEnrollmentStatus {
  return { state: 'done', at: AT, result }
}

describe('enrollment copy', () => {
  it('words every line a user reads about an enrollment', () => {
    expect(ENROLLMENT_RUNNING_MESSAGE).toBe('Enrolling a certificate. This usually takes under a minute.')
    expect(tlsRotatedMessage('https://10.0.0.5:9090')).toBe(
      'TLS certificate rotated for https://10.0.0.5:9090. The agent is now serving the new certificate.',
    )
    expect(hostVerifiedMessage('https://10.0.0.5:9090')).toBe('Host verified. The agent is served over https://10.0.0.5:9090.')
    expect(enrolledOverPlainHttpMessage('https://10.0.0.5:9090')).toBe(
      "Certificate enrolled over plain HTTP and accepted on first use. The agent is now served over https://10.0.0.5:9090. Compare the fingerprint in this host's keypair dialog with the one the agent prints at startup (docker logs hlm-agent).",
    )
    expect(RETRY_WITH_FINISH_SETUP).toBe('Open Finish setup to try again.')
    expect(RETRY_WITH_ROTATE_TLS).toBe("Use Rotate TLS on this host's row to try again.")
    expect(ENROLLMENT_INTERRUPTED_MESSAGE).toBe(
      'The dashboard restarted while this certificate was being enrolled, so the result was not recorded. Run Rotate TLS again.',
    )
    expect(PENDING_HOST_INTERRUPTED_MESSAGE).toBe(
      'The dashboard restarted while this host was being verified, so the result was not recorded. Open Finish setup and verify again.',
    )
    expect(ENROLLMENT_ERRORED_MESSAGE).toBe('The enrollment stopped with an error before its result was known. Run Rotate TLS again.')
    expect(PENDING_HOST_ERRORED_MESSAGE).toBe(
      'The verification stopped with an error before its result was known. Open Finish setup and verify again.',
    )
    expect(ENROLLMENT_ALREADY_RUNNING_MESSAGE).toBe('A certificate is already being enrolled for this host. Wait for it to finish.')
    expect(ENROLLMENT_START_FAILED_MESSAGE).toBe("Couldn't start the enrollment. Reload the page and try again.")
    expect(VERIFY_INTERRUPTED_MESSAGE).toBe('The dashboard restarted during verification, so the result was not recorded.')
    expect(VERIFY_ERRORED_MESSAGE).toBe('The verification stopped with an error before its result was known.')
  })
})

describe('hostRunRefusalMessage', () => {
  it('names the run that holds the host', () => {
    expect(hostRunRefusalMessage('enrollment_already_running')).toBe(ENROLLMENT_ALREADY_RUNNING_MESSAGE)
    expect(hostRunRefusalMessage('update_already_running')).toBe(hostFailureMessage('update_already_running', ''))
  })
})

describe('enrollmentRowFeedback', () => {
  it('says an enrollment is running, on a verified host and a half-set-up one alike', () => {
    for (const host of [VERIFIED, HALF_SET_UP]) {
      expect(enrollmentRowFeedback({ state: 'running', at: AT }, host)).toEqual({ severity: 'info', message: ENROLLMENT_RUNNING_MESSAGE })
    }
  })

  it('reports a rotation over HTTPS as a success that names the address', () => {
    const status = done({ ok: true, agentUrl: 'https://10.0.0.5:9090', enrolledOverPlainHttp: false, firstVerification: false })
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({ severity: 'success', message: tlsRotatedMessage('https://10.0.0.5:9090') })
  })

  it.each([false, true])('reports a first verification as the host being verified (over plain HTTP: %p)', (enrolledOverPlainHttp) => {
    const status = done({ ok: true, agentUrl: 'https://10.0.0.5:9090', enrolledOverPlainHttp, firstVerification: true })
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({ severity: 'success', message: hostVerifiedMessage('https://10.0.0.5:9090') })
  })

  it('warns after an enrollment over plain HTTP, and tells the user to compare the fingerprint', () => {
    const status = done({ ok: true, agentUrl: 'https://10.0.0.5:9090', enrolledOverPlainHttp: true, firstVerification: false })
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({
      severity: 'warning',
      message: enrolledOverPlainHttpMessage('https://10.0.0.5:9090'),
    })
  })

  it('warns, without a second retry hint, when the agent answered over plain HTTP and nobody confirmed', () => {
    const status = done({ ok: false, code: 'plaintext_confirmation_required', message: 'raw detail' })
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({
      severity: 'warning',
      message: tlsFailureMessage('plaintext_confirmation_required', 'raw detail'),
    })
  })

  it.each(TLS_FAILURE_CODES.filter((code) => code !== 'plaintext_confirmation_required'))(
    'names the control that retries a %s failure, and names none when a retry cannot help',
    (code) => {
      const status = done({ ok: false, code, message: 'raw detail' })
      const message = tlsFailureMessage(code, 'raw detail')
      const retryable = !tlsFailureCopy(code).retryUseless
      expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({
        severity: 'error',
        message: retryable ? `${message} ${RETRY_WITH_ROTATE_TLS}` : message,
      })
      expect(enrollmentRowFeedback(status, HALF_SET_UP)).toEqual({
        severity: 'error',
        message: retryable ? `${message} ${RETRY_WITH_FINISH_SETUP}` : message,
      })
    },
  )

  it('says the result was not recorded after a restart, and names the control each kind of host has', () => {
    const status: TlsEnrollmentStatus = { state: 'interrupted', at: AT }
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({ severity: 'error', message: ENROLLMENT_INTERRUPTED_MESSAGE })
    expect(enrollmentRowFeedback(status, HALF_SET_UP)).toEqual({ severity: 'error', message: PENDING_HOST_INTERRUPTED_MESSAGE })
  })

  it('says the run stopped with an error, and names the control each kind of host has', () => {
    const status: TlsEnrollmentStatus = { state: 'errored', at: AT }
    expect(enrollmentRowFeedback(status, VERIFIED)).toEqual({ severity: 'error', message: ENROLLMENT_ERRORED_MESSAGE })
    expect(enrollmentRowFeedback(status, HALF_SET_UP)).toEqual({ severity: 'error', message: PENDING_HOST_ERRORED_MESSAGE })
  })
})
