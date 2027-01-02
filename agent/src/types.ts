/**
 * Shared API contract types for the homelab-manager agent.
 * The main app imports these to stay in sync with the agent's response shapes.
 * A body the manager parses at runtime is declared as a zod schema with its type inferred, so the
 * check the manager runs and the type the agent sends cannot drift apart.
 */

import { z } from 'zod';
import { zCancelBlock } from './types/protocol';

/** Set on every response the agent sends. The manager treats a failure without it as an answer from something else. */
export const AGENT_IDENTITY_HEADER = 'X-Homelab-Agent';

/** The header's value: the agent wire protocol this agent speaks. Changes only on a breaking wire change, never with the release version, since unauthenticated responses carry it. */
export const AGENT_PROTOCOL_VERSION = 1;

/** Image label CI stamps with the hash of the agent's build inputs, read from the registry to tell a rebuild from a change. */
export const AGENT_SOURCE_HASH_LABEL = 'io.github.jaredglaser.homelab-manager.agent-source';

/** Successful or failed result from /stacks/deploy, /stacks/teardown, /stacks/restart. */
export const zAgentStackResponse = z.object({
  status: z.enum(['success', 'failed']),
  stdout: z.string(),
  stderr: z.string(),
  /** Null when the process was killed and never reported an exit. */
  exitCode: z.number().nullable().optional(),
});
export type AgentStackResponse = z.infer<typeof zAgentStackResponse>;

/**
 * Sent with /stacks/deploy and /stacks/update, so that the agent can tell the `.env` file the manager wrote from one the
 * user put there. An older manager sends none, and the agent then replaces or deletes any `.env` file.
 */
export const zAgentEnvFileCheck = z.object({
  /** SHA-256 of every `.env` content the manager has sent for this stack and host, the one in this request included. */
  sentHashes: z.array(z.string()),
  /** False when no variable has a value. `envContent` can still hold lines such as `NAME=''`. */
  hasValues: z.boolean(),
});
export type AgentEnvFileCheck = z.infer<typeof zAgentEnvFileCheck>;

/** Body of /stacks/cancel. The agent names the run in the first frame of its stream. */
export const zAgentStackCancelRequest = z.object({ runId: z.string() });
export type AgentStackCancelRequest = z.infer<typeof zAgentStackCancelRequest>;

/**
 * `ended` covers a run the agent does not know as well as one that has already ended, and `cancelling` means it is
 * stopping the run. Any other value is one of `zCancelBlock`'s reasons, and says why it cannot stop it right now.
 */
export const zAgentStackCancelResponse = z.object({ outcome: z.enum(['cancelling', 'ended', ...zCancelBlock.options]) });
export type AgentStackCancelResponse = z.infer<typeof zAgentStackCancelResponse>;

/** Result from /containers/{id}/start, /stop and /restart. */
export const zAgentContainerControlResponse = z.object({ status: z.literal('success') });
export type AgentContainerControlResponse = z.infer<typeof zAgentContainerControlResponse>;

/** The agent's answer to a restart of its own container, sent before the restart ends its process. */
export const zAgentSelfRestartResponse = z.object({ started: z.literal(true) });
export type AgentSelfRestartResponse = z.infer<typeof zAgentSelfRestartResponse>;

export const zAgentContainerRestartResponse = z.union([zAgentContainerControlResponse, zAgentSelfRestartResponse]);

/** POST /agent/update: the agent already runs the target image, or it started the helper that swaps it. */
export const zAgentUpdateResponse = z.union([
  z.object({ updateAvailable: z.literal(false) }),
  z.object({ started: z.literal(true) }),
]);
export type AgentUpdateResponse = z.infer<typeof zAgentUpdateResponse>;

const zAgentStackInventoryEntry = z.object({
  name: z.string(),
  hasComposeFile: z.literal(true),
  composeHash: z.string(),
});
export type AgentStackInventoryEntry = z.infer<typeof zAgentStackInventoryEntry>;

const zAgentStackInventoryError = z.object({
  name: z.string(),
  message: z.string(),
});
export type AgentStackInventoryError = z.infer<typeof zAgentStackInventoryError>;

export const zAgentStackInventoryResponse = z.object({
  stacks: z.array(zAgentStackInventoryEntry),
  errors: z.array(zAgentStackInventoryError).optional(),
});
export type AgentStackInventoryResponse = z.infer<typeof zAgentStackInventoryResponse>;

export const zAgentStackComposeResponse = z.object({
  stack: z.string(),
  composeContent: z.string(),
  composeHash: z.string(),
});
export type AgentStackComposeResponse = z.infer<typeof zAgentStackComposeResponse>;

/**
 * Liveness response from the unauthenticated /health endpoint
 * (HTTP 200 when healthy, 503 when unhealthy). Status only:
 * version and capability detail require the authenticated /info endpoint.
 */
export const zAgentHealthCheckResponse = z.object({
  status: z.enum(['healthy', 'unhealthy']),
});
export type AgentHealthCheckResponse = z.infer<typeof zAgentHealthCheckResponse>;

/** For telling whether an agent answered at all: any status string counts, including one this manager does not know. */
export const zAgentHealthCheckResponseFromAnyAgent = zAgentHealthCheckResponse.extend({
  status: z.string(),
});

/**
 * Why a TLS enrollment call failed. The agent reports these in its JSON error bodies and the manager
 * raises the rest itself, so the UI maps a failure to its fix instead of matching on prose. Codes stay
 * granular because the code branches on them; the copy they map to may collapse several onto one
 * message when the operator's next step is the same.
 */
export const TLS_FAILURE_CODES = [
  // Reported by the agent over the wire.
  'not_configured_for_tls',
  'invalid_request',
  'challenge_expired',
  'signature_invalid',
  'challenge_reused',
  'key_generation_failed',
  'key_write_failed',
  'cert_sign_failed',
  'cert_write_failed',
  'restricted_plain_http',
  'internal_error',
  // Raised by the manager, either before the agent is called or after it answers.
  'pin_missing',
  'cert_unverifiable',
  'agent_unreachable',
  'plaintext_confirmation_required',
  'no_cert_returned',
  'store_failed',
  'restart_unavailable',
  'poll_timeout',
  'no_keypair',
  'unexpected_agent_response',
  'agent_not_answering',
  'unexpected_redirect',
] as const;
export type TlsFailureCode = (typeof TLS_FAILURE_CODES)[number];

const MANAGER_ONLY_TLS_CODES: ReadonlySet<string> = new Set(['agent_not_answering', 'unexpected_redirect']);

/** Narrows a code an agent sent. Excludes the codes only the manager raises. */
export function isTlsFailureCode(value: unknown): value is TlsFailureCode {
  return typeof value === 'string' && !MANAGER_ONLY_TLS_CODES.has(value) && (TLS_FAILURE_CODES as readonly string[]).includes(value);
}

export const AGENT_ROUTE_FAILURE_CODES = [
  'invalid_json',
  'invalid_request_body',
  'invalid_stack_name',
  'invalid_service_name',
  'missing_stack_field',
  'missing_service_field',
  'invalid_scope',
  'invalid_stack_path',
  'stack_not_found',
  'compose_spawn_failed',
  'stack_write_failed',
  'foreign_env_file',
  'missing_deploy_fields',
  'invalid_deploy_fields',
  'invalid_env_content',
  'invalid_force_recreate',
  'compose_too_large',
  'env_too_large',
  'stacks_dir_unreadable',
  'compose_read_failed',
  'update_docker_unavailable',
  'update_request_invalid',
  'update_target_not_pinned',
  'update_target_repo_mismatch',
  'update_in_progress',
  'update_start_failed',
  'container_not_found',
  'container_state_unchanged',
  'container_control_failed',
] as const;
export const zAgentRouteFailureCode = z.enum(AGENT_ROUTE_FAILURE_CODES);
export type AgentRouteFailureCode = z.infer<typeof zAgentRouteFailureCode>;

export function isAgentRouteFailureCode(value: unknown): value is AgentRouteFailureCode {
  return typeof value === 'string' && (AGENT_ROUTE_FAILURE_CODES as readonly string[]).includes(value);
}

/** The codes POST /agent/update refuses with. The Hosts page branches on this set, so a code from another route stays generic there. */
export const AGENT_UPDATE_FAILURE_CODES = [
  'update_docker_unavailable',
  'update_request_invalid',
  'update_target_not_pinned',
  'update_target_repo_mismatch',
  'update_in_progress',
  'update_start_failed',
] as const satisfies readonly AgentRouteFailureCode[];
export type AgentUpdateFailureCode = (typeof AGENT_UPDATE_FAILURE_CODES)[number];

export function isAgentUpdateFailureCode(value: unknown): value is AgentUpdateFailureCode {
  return typeof value === 'string' && (AGENT_UPDATE_FAILURE_CODES as readonly string[]).includes(value);
}

/** The agent's JSON error shape wherever it reports a TLS failure: a human message plus the reason. */
export const zAgentErrorBody = z.object({
  error: z.string(),
  code: z.custom<TlsFailureCode>(isTlsFailureCode),
});
export type AgentErrorBody = z.infer<typeof zAgentErrorBody>;

/** Accepts a missing or unknown code, which an older or newer agent may send. */
export const zAgentErrorBodyFromAnyAgent = zAgentErrorBody.extend({
  code: zAgentErrorBody.shape.code.optional().catch(undefined),
});

/** GET /tls/challenge. */
export const zAgentTlsChallengeResponse = z.object({
  nonce: z.string().min(1),
  expiresAt: z.number(),
  tlsConfigured: z.boolean(),
});
export type AgentTlsChallengeResponse = z.infer<typeof zAgentTlsChallengeResponse>;

/** The first agents with a challenge route send no `tlsConfigured`. */
export const zAgentTlsChallengeResponseFromAnyAgent = zAgentTlsChallengeResponse.extend({
  tlsConfigured: z.boolean().default(true),
});

/** POST /tls/enroll. */
export const zAgentTlsEnrollResponse = z.object({
  certPem: z.string().includes('BEGIN CERTIFICATE'),
  selfRestartScheduled: z.boolean(),
});
export type AgentTlsEnrollResponse = z.infer<typeof zAgentTlsEnrollResponse>;

/** v0.3.0 and older agents never restart themselves and send no `selfRestartScheduled`. */
export const zAgentTlsEnrollResponseFromAnyAgent = zAgentTlsEnrollResponse.extend({
  selfRestartScheduled: z.boolean().default(false),
});

/** The agent's JSON error body for a route failure. `detail` carries upstream text a route did not fold into `error`. */
export const zAgentRouteErrorBody = z.object({
  error: z.string(),
  code: zAgentRouteFailureCode,
  detail: z.string().optional(),
});
export type AgentRouteErrorBody = z.infer<typeof zAgentRouteErrorBody>;

/**
 * How the manager reads an error body. An agent older or newer than the manager can send no code or one
 * this manager does not know, and that has to degrade to generic copy instead of rejecting the message.
 */
export const zAgentRouteErrorBodyFromAnyAgent = zAgentRouteErrorBody.extend({
  code: zAgentRouteFailureCode.optional().catch(undefined),
});

/** Text the manager stores and every user loads. The longest valid image reference is 455 characters, and Postgres refuses a NUL. */
const zReportedText = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((text) => !text.includes('\0'), 'Contains a NUL character');

const zAgentDockerCapability = z.object({
  available: z.boolean(),
  version: zReportedText.optional(),
  apiVersion: zReportedText.optional(),
});
export type AgentDockerCapability = z.infer<typeof zAgentDockerCapability>;

/** Detail response from the authenticated /info endpoint (HTTP 200 when healthy, 503 when unhealthy). */
export const zAgentInfoResponse = z.object({
  status: z.enum(['healthy', 'unhealthy']),
  agentVersion: zReportedText,
  // Absent on agents predating image reporting; null means the agent looked and could not tell.
  agentImage: zReportedText.nullable().optional(),
  agentImageTag: zReportedText.nullable().optional(),
  // Absent on agents predating digest reporting. Null means the agent could not tell.
  agentImageDigest: zReportedText.nullable().optional(),
  // Absent on agents predating source stamping. Null on an image built without AGENT_SOURCE_HASH (local builds).
  agentSourceHash: zReportedText.nullable().optional(),
  capabilities: z.object({
    docker: zAgentDockerCapability,
  }),
});
export type AgentInfoResponse = z.infer<typeof zAgentInfoResponse>;
