import type { AgentHealthCheckResponse, AgentInfoResponse } from '@homelab-manager/agent/types';
import { agentFetch, isCertificateRejectionError, isMissingPinError, isTlsHandshakeError, toPlainHttpUrl } from '@/lib/clients/agent-http';

export interface AgentInfoDetail {
  version?: string;
  dockerVersion?: string;
  agentImage?: string | null;
  agentImageTag?: string | null;
  agentImageDigest?: string | null;
  agentSourceHash?: string | null;
  infoSupported?: boolean;
}

/**
 * Why a health check failed. `offline` means nothing answered at the network level. `unreachable`
 * means something answered but is not a healthy agent. `awaiting-enrollment` means the agent
 * answered on plain HTTP because it holds no certificate, whether or not the manager still has a pin for it.
 * `agent-unhealthy` means the agent answered /health and reported itself unhealthy (it cannot reach Docker).
 * `certificate-rejected` means TLS verification refused the agent's certificate (pin mismatch, expired, or a name the URL uses that it does not cover).
 */
export type AgentHealthFailureReason =
  | 'offline'
  | 'unreachable'
  | 'awaiting-enrollment'
  | 'agent-unhealthy'
  | 'certificate-rejected';

export type AgentHealthResult =
  | ({ healthy: true } & AgentInfoDetail)
  | {
      healthy: false;
      reason?: AgentHealthFailureReason;
      /** The manager holds no pinned certificate for the https URL, so nothing was sent to it. */
      pinMissing?: true;
      error: string;
    };

const HEALTH_CHECK_TIMEOUT_MS = 5000;

// The agent-side parsers are not a control here: a hostile agent puts what it likes in
// the JSON body, and these land in unbounded TEXT columns every user then loads.
const MAX_REPORTED_FIELD_LENGTH = 256;

const MAX_UNHEALTHY_BODY_BYTES = 4096;

function boundedAgentField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_REPORTED_FIELD_LENGTH) return null;
  return trimmed;
}

/**
 * Fetch version and capability detail from the agent's authenticated /info
 * endpoint. Best-effort: returns an empty object on any failure so liveness
 * reporting is never blocked by missing detail.
 * getToken failures are silent (expected for pending/unenrolled hosts).
 * HTTP errors and network failures are logged so operators can diagnose why
 * version info is missing on the Hosts page.
 *
 * @returns `infoSupported: false` when the agent predates /info (404), which
 * callers use to tell "version unknown" apart from "version unchanged".
 * `agentImage`/`agentImageTag` are null when the agent predates image reporting or could not tell.
 */
async function fetchAgentInfo(
  agentUrl: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
  getToken: () => Promise<string>,
  caCertPem?: string | null,
): Promise<AgentInfoDetail> {
  let token: string;
  try {
    token = await getToken();
  } catch {
    return {};
  }

  try {
    const response = await agentFetch(`${agentUrl}/info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    }, { caCertPem }, fetchFn);
    if (response.status === 404) {
      console.info(
        `[agent-health] ${agentUrl} has no /info endpoint; agent predates authenticated version reporting`
      );
      return { infoSupported: false };
    }
    if (!response.ok) {
      console.error(`[agent-health] /info returned ${response.status} for ${agentUrl}`);
      return {};
    }
    const data = (await response.json()) as AgentInfoResponse;
    return {
      version: boundedAgentField(data.agentVersion) ?? undefined,
      dockerVersion: boundedAgentField(data.capabilities?.docker?.version) ?? undefined,
      agentImage: boundedAgentField(data.agentImage),
      agentImageTag: boundedAgentField(data.agentImageTag),
      agentImageDigest: boundedAgentField(data.agentImageDigest),
      agentSourceHash: boundedAgentField(data.agentSourceHash),
      infoSupported: true,
    };
  } catch (err) {
    console.error(
      `[agent-health] /info request failed for ${agentUrl}:`,
      err instanceof Error ? err.message : err
    );
    return {};
  }
}

/**
 * Check the health of an agent by calling its unauthenticated /health endpoint
 * (liveness only, the agent strips version and capability detail from it).
 * When `getToken` is provided, version info is fetched from the authenticated
 * /info endpoint; failures there do not affect the healthy verdict.
 * Never throws: all errors are captured in the result.
 *
 * @param fetchFn - Injectable fetch function for testing (defaults to globalThis.fetch)
 * @param getToken - Optional JWT minter for the authenticated /info request
 */
export async function checkAgentHealth(
  agentUrl: string,
  timeoutMs: number = HEALTH_CHECK_TIMEOUT_MS,
  fetchFn: typeof fetch = globalThis.fetch,
  getToken?: () => Promise<string>,
  /** Pinned per-host TLS certificate (PEM), used when the agent URL is https. */
  caCertPem?: string | null,
): Promise<AgentHealthResult> {
  try {
    const response = await agentFetch(`${agentUrl}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    }, { caCertPem }, fetchFn);

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      return { healthy: false, reason: 'unreachable', error: 'Agent URL returned an unexpected redirect' };
    }

    if (!response.ok) {
      if (response.status === 503 && (await reportsItselfUnhealthy(response))) {
        return { healthy: false, reason: 'agent-unhealthy', error: 'Agent reported itself unhealthy' };
      }
      return {
        healthy: false,
        reason: 'unreachable',
        error: `Agent returned status ${response.status}`,
      };
    }

    // Validate the body shape to confirm this is an agent response, not an
    // unrelated HTTP server that happens to return 200.
    let body: AgentHealthCheckResponse;
    try {
      body = (await response.json()) as AgentHealthCheckResponse;
    } catch {
      return { healthy: false, reason: 'unreachable', error: `Agent returned non-JSON response (status ${response.status})` };
    }
    if (body?.status !== 'healthy') {
      return { healthy: false, reason: 'unreachable', error: 'Agent /health response missing expected status field' };
    }

    const info = getToken
      ? await fetchAgentInfo(agentUrl, timeoutMs, fetchFn, getToken, caCertPem)
      : {};

    return { healthy: true, ...info };
  } catch (err: unknown) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return {
        healthy: false,
        reason: 'offline',
        error: `Health check timed out after ${timeoutMs}ms`,
      };
    }

    if (isMissingPinError(err) || isTlsHandshakeError(err)) {
      const restricted = await probePlainHttpAgent(agentUrl, timeoutMs, fetchFn);
      if (restricted) {
        return {
          healthy: false,
          reason: 'awaiting-enrollment',
          error:
            'The agent is serving plain HTTP awaiting TLS enrollment, so the manager cannot verify it over https. Open the Hosts page and run Rotate TLS on this host to enroll a replacement certificate.',
        };
      }
    }

    if (isCertificateRejectionError(err)) {
      return {
        healthy: false,
        reason: 'certificate-rejected',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return {
      healthy: false,
      reason: 'offline',
      ...(isMissingPinError(err) ? { pinMissing: true as const } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function reportsItselfUnhealthy(response: Response): Promise<boolean> {
  const text = await readBoundedText(response, MAX_UNHEALTHY_BODY_BYTES);
  if (text === null) return false;
  try {
    return (JSON.parse(text) as AgentHealthCheckResponse | null)?.status === 'unhealthy';
  } catch {
    return false;
  }
}

/** Null when the body is larger than the limit: the agent's own body is a few dozen bytes, so anything bigger is not it. */
async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A plain-HTTP /health body carrying a status field identifies the agent, whether it reports healthy or not. */
async function probePlainHttpAgent(agentUrl: string, timeoutMs: number, fetchFn: typeof fetch): Promise<boolean> {
  let plainHttpUrl: string;
  try {
    const parsed = new URL(agentUrl);
    if (parsed.protocol !== 'https:') return false;
    plainHttpUrl = toPlainHttpUrl(parsed);
  } catch {
    return false;
  }
  try {
    const response = await fetchFn(`${plainHttpUrl}/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await response.json().catch(() => null)) as { status?: unknown } | null;
    return typeof body?.status === 'string';
  } catch {
    return false;
  }
}
