import type { z } from 'zod';

// Bun fetch pinned 1.4.4 ignores a node:https Agent dispatcher but honors its native tls option.
export interface AgentTlsContext {
  /** PEM of the pinned per-host certificate. http/ws URLs ignore it. An https/wss URL without it refuses to connect. */
  caCertPem?: string | null;
}

/** The part of fetch that agent requests use, without statics such as `preconnect`. */
export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

interface RequestInitWithTls extends RequestInit {
  tls?: { ca?: string; rejectUnauthorized: boolean };
}

export const MISSING_PIN_RECOVERY_HINT = 'See the agent TLS recovery steps in the self-hosting guide.';

const MISSING_CERT_MESSAGE =
  `No pinned TLS certificate for this HTTPS agent URL, so the manager cannot verify the agent. ${MISSING_PIN_RECOVERY_HINT}`;

/** The refusal agentFetch throws when a TLS agent URL has no pinned certificate. */
export class AgentTlsPinMissingError extends Error {
  readonly code = 'pin_missing' as const;

  constructor() {
    super(MISSING_CERT_MESSAGE);
    this.name = 'AgentTlsPinMissingError';
  }
}

/** The pinned certificate could not be read, which says nothing about whether there is one. */
export class AgentCertificateUnreadError extends Error {
  constructor(cause: unknown) {
    super(`Reading the pinned certificate failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'AgentCertificateUnreadError';
  }
}

/** The pin an agent URL needs, or null when it needs none or the host has none. */
export async function readPinnedCert(url: string, read: () => Promise<string | null>): Promise<string | null> {
  if (!isTlsUrl(url)) return null;
  try {
    return await read();
  } catch (err) {
    throw new AgentCertificateUnreadError(err);
  }
}

export function missingPinMessage(host: string): string {
  return `No pinned TLS certificate for host: ${host}. ${MISSING_PIN_RECOVERY_HINT}`;
}

export const MISSING_PIN_CLOSE_REASON = `No pinned TLS certificate. ${MISSING_PIN_RECOVERY_HINT}`;

/** True for URL schemes whose TLS handshake needs the pinned per-host certificate (https, wss). */
export function isTlsUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'https:' || protocol === 'wss:';
  } catch {
    return false;
  }
}

/**
 * The only sanctioned way to fetch an agent URL. An https URL with no pinned cert throws here
 * instead of failing TLS verification deeper in the stack, which the caller retries as a fake
 * agent outage.
 */
export async function agentFetch(
  url: string,
  init: BunFetchRequestInit,
  tls: AgentTlsContext,
  fetchImpl: FetchFn = fetch,
): Promise<Response> {
  const caCertPem = tls.caCertPem?.trim();
  if (!isTlsUrl(url)) {
    return fetchImpl(url, init);
  }
  if (!caCertPem) {
    throw new AgentTlsPinMissingError();
  }
  const initWithTls: RequestInitWithTls = { ...init, tls: { ca: caCertPem, rejectUnauthorized: true } };
  return fetchImpl(url, initWithTls);
}

interface AgentWebSocketOptions {
  headers?: Record<string, string>;
}

interface WebSocketOptionsWithTls extends AgentWebSocketOptions {
  tls?: { ca: string; rejectUnauthorized: boolean };
}

/**
 * WebSocket counterpart of agentFetch with the same wss-pinning invariant. Bun accepts the
 * header/tls options object here, and the DOM lib types only allow protocol strings, hence the cast.
 */
export function openAgentWebSocket(url: string, options: AgentWebSocketOptions, tls: AgentTlsContext): WebSocket {
  const caCertPem = tls.caCertPem?.trim();
  if (!isTlsUrl(url)) {
    // Only pass the options object when there are headers: DOM-standard WebSocket
    // constructors interpret a second argument as a protocols list, and Bun's
    // header object is only meaningful when headers are actually set.
    const hasHeaders = options.headers !== undefined && Object.keys(options.headers).length > 0;
    return hasHeaders ? new WebSocket(url, options as unknown as string[]) : new WebSocket(url);
  }
  if (!caCertPem) {
    throw new AgentTlsPinMissingError();
  }
  const optionsWithTls: WebSocketOptionsWithTls = {
    ...options,
    tls: { ca: caCertPem, rejectUnauthorized: true },
  };
  return new WebSocket(url, optionsWithTls as unknown as string[]);
}

/** True for the refusal agentFetch throws when a TLS agent URL has no pinned certificate. */
export function isMissingPinError(err: unknown): boolean {
  return err instanceof AgentTlsPinMissingError;
}

/** Bun sets `code` on the error that fetch throws. Node, which runs the server under `bun dev`, sets it on that error's `cause`. */
function fetchErrorCode(err: unknown): { code?: string; syscall?: string } {
  const cause = err instanceof Error ? err.cause : undefined;
  const found = [err, cause].find((e): e is Error & { code: unknown; syscall?: unknown } => e instanceof Error && 'code' in e);
  if (found === undefined) return {};
  return {
    code: typeof found.code === 'string' ? found.code : undefined,
    syscall: typeof found.syscall === 'string' ? found.syscall : undefined,
  };
}

const CERTIFICATE_REJECTION_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** True when TLS verification refused the certificate the agent presented, read off the error's code and never its message. */
export function isCertificateRejectionError(err: unknown): boolean {
  const { code } = fetchErrorCode(err);
  return code !== undefined && CERTIFICATE_REJECTION_CODES.has(code);
}

/** True when the server on a TLS port did not speak TLS, which is how an agent without a certificate answers. */
export function isTlsHandshakeError(err: unknown): boolean {
  const { code } = fetchErrorCode(err);
  return code === 'EPROTO' || code === 'ERR_SSL_WRONG_VERSION_NUMBER';
}

const NO_CONNECTION_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAFNOSUPPORT',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** True only when the agent cannot have received anything. Node also reports ETIMEDOUT when an open connection dies, and its syscall is then `read` or `write`. */
export function isNoConnectionError(err: unknown): boolean {
  const { code, syscall } = fetchErrorCode(err);
  return code !== undefined && NO_CONNECTION_CODES.has(code) && syscall !== 'read' && syscall !== 'write';
}

const CERTIFICATE_PROBE_TIMEOUT_MS = 5_000;

/** Without a pin nothing the server says can be trusted, so this reads only how the handshake failed. A refused certificate ends it before the request is sent. */
export async function servesUnverifiableCert(url: string, fetchImpl: FetchFn = fetch): Promise<boolean> {
  const target = new URL(url);
  target.username = '';
  target.password = '';
  const init: RequestInitWithTls = {
    redirect: 'manual',
    signal: AbortSignal.timeout(CERTIFICATE_PROBE_TIMEOUT_MS),
    tls: { rejectUnauthorized: true },
  };
  try {
    await fetchImpl(target.href, init);
    return false;
  } catch (err) {
    return isCertificateRejectionError(err);
  }
}

/** The plain-HTTP sibling of a TLS agent URL, which is the address an agent without a certificate serves. */
export function toPlainHttpUrl(parsed: URL): string {
  const http = new URL(parsed.toString());
  http.protocol = 'http:';
  return http.toString().replace(/\/$/, '');
}

// A proxy's error page can stand in for the agent's reply, and the whole body would reach the operator's row.
const MAX_AGENT_FAILURE_DETAIL_CHARS = 300;
export const MAX_AGENT_FAILURE_BODY_BYTES = 8192;

export interface BoundedBodyRead {
  text: string;
  /** Set when the read ended on a stream error or on timeoutMs, so text is only what arrived before it. */
  failure?: 'error' | 'timeout';
}

/** timeoutMs bounds the whole read: a peer that sends headers and then holds the body open must not hold the caller for the request's own budget. */
export async function readBoundedBodyResult(response: Response, maxBytes: number, timeoutMs?: number): Promise<BoundedBodyRead> {
  const reader = response.body?.getReader();
  if (!reader) return { text: '' };
  const decoder = new TextDecoder();
  // AbortSignal.timeout, not setTimeout: tests that fire setTimeout immediately would otherwise expire every read.
  const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const expired = deadline && new Promise<'timeout'>((resolve) => deadline.addEventListener('abort', () => resolve('timeout'), { once: true }));
  let text = '';
  let total = 0;
  let failure: BoundedBodyRead['failure'];
  try {
    while (total < maxBytes) {
      const next = expired ? await Promise.race([reader.read(), expired]) : await reader.read();
      if (next === 'timeout') {
        failure = 'timeout';
        break;
      }
      if (next.done) break;
      total += next.value.byteLength;
      text += decoder.decode(next.value, { stream: true });
    }
  } catch (err) {
    failure = 'error';
    console.error(`[agent-http] Reading the body of HTTP ${response.status} from ${response.url || 'an agent URL'} failed after ${total} bytes: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  if (failure === 'timeout') {
    console.error(`[agent-http] Reading the body of HTTP ${response.status} from ${response.url || 'an agent URL'} timed out after ${timeoutMs} ms with ${total} bytes read`);
  }
  return failure ? { text, failure } : { text };
}

export async function readBoundedBody(response: Response, maxBytes: number, timeoutMs?: number): Promise<string> {
  return (await readBoundedBodyResult(response, maxBytes, timeoutMs)).text;
}

// Control characters include newlines, so a plain-text body cannot start a forged log line.
export function singleLine(text: string): string {
  const flat = text.replace(/\p{Cc}+/gu, ' ').trim();
  return flat.length > MAX_AGENT_FAILURE_DETAIL_CHARS ? `${flat.slice(0, MAX_AGENT_FAILURE_DETAIL_CHARS)}...` : flat;
}

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function isTimeoutError(err: unknown): boolean {
  // Some runtimes surface AbortSignal.timeout() as a plain AbortError.
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/** The first field of a body that is off its contract, for the server log. */
export function describeMismatch(error: z.ZodError): string {
  const [first] = error.issues;
  const issue = first.code === 'invalid_union' ? first.errors[0]?.[0] ?? first : first;
  return `${issue.path.join('.') || 'the whole body'}: ${issue.message}`;
}

/** `problem` can quote the start of the reply, so it goes to the server log and is never shown to a user. */
export type AgentReply<T> = { ok: true; data: T } | { ok: false; problem: string; timedOut: boolean; cut?: true };

export async function readAgentReply<T>(response: Response, contract: z.ZodType<T>): Promise<AgentReply<T>> {
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    return { ok: false, problem: `the body did not arrive whole: ${err instanceof Error ? err.message : String(err)}`, timedOut: isTimeoutError(err), cut: true };
  }
  return checkAgentBody(text, contract);
}

export function checkAgentBody<T>(text: string, contract: z.ZodType<T>): AgentReply<T> {
  const body = parseJson(text);
  if (body === undefined) return { ok: false, problem: `not JSON: ${singleLine(text) || 'empty body'}`, timedOut: false };
  const parsed = contract.safeParse(body);
  return parsed.success ? { ok: true, data: parsed.data } : { ok: false, problem: describeMismatch(parsed.error), timedOut: false };
}
