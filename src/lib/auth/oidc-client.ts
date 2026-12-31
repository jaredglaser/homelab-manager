import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { z } from 'zod';
import { SignInFailure } from '@/lib/auth/sign-in-failure';
import { errorCode, groupsFromClaim, loggedOAuthError } from '@/lib/auth/sign-in-log';
import type { OidcTokens } from '@/lib/auth/types';
import { isCertificateRejectionError } from '@/lib/clients/agent-http';

// These payloads come from the OIDC provider over the network, so validate them like any
// other untrusted input. Required fields must be strings; optional fields are parsed
// leniently (`.catch`) because providers vary in what they advertise and a malformed
// optional field should not fail discovery or token exchange.
const discoveryResponseSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  userinfo_endpoint: z.string(),
  jwks_uri: z.string(),
  end_session_endpoint: z.string().optional().catch(undefined),
  id_token_signing_alg_values_supported: z.array(z.string()).optional().catch(undefined),
});

const tokenResponseSchema = z.object({
  access_token: z.string(),
  id_token: z.string(),
  refresh_token: z.string().optional().catch(undefined),
});

const userinfoResponseSchema = z
  .object({ groups: z.unknown() })
  .catch({ groups: undefined });

const tokenErrorSchema = z.object({ error: z.string() });

// What a reverse proxy answers when the provider behind it is down.
const GATEWAY_ERROR_STATUSES = new Set([502, 503, 504]);

// RFC 6749 section 5.2. invalid_grant is left out: it is about this one sign-in, not about the client's settings.
const CLIENT_REFUSED_ERRORS = new Set(['invalid_client', 'unauthorized_client']);

// One deadline for all requests of a sign-in: the production server closes a GET after 10 seconds of silence, and the browser then shows its own error.
const SIGN_IN_DEADLINE_MS = 7_000;

function fetchFailureDetail(err: unknown): string {
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return 'no answer in time';
  // Node's fetch, which serves the dev server, puts the code on the cause.
  return errorCode(err) ?? (err instanceof Error ? errorCode(err.cause) : undefined) ?? 'no connection';
}

export interface OidcConfig {
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface OidcEndpoints {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint: string;
  jwksUri: string;
  endSessionEndpoint: string | null;
  idTokenSigningAlgs: string[];
}

export class OidcClient {
  private endpoints: OidcEndpoints | null = null;
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly config: OidcConfig,
    fetchFn: typeof fetch = globalThis.fetch,
    private readonly deadline: AbortSignal = AbortSignal.timeout(SIGN_IN_DEADLINE_MS),
  ) {
    this.fetchFn = fetchFn;
  }

  /** Reads the whole answer, so a provider that stops halfway counts as not reached instead of as a bad answer. */
  private async request(what: string, input: string, init?: RequestInit): Promise<Response> {
    let response: Response;
    let body: ArrayBuffer;
    try {
      response = await this.fetchFn(input, { ...init, signal: this.deadline });
      body = await response.arrayBuffer();
    } catch (err) {
      const untrusted =
        isCertificateRejectionError(err) || (err instanceof Error && isCertificateRejectionError(err.cause));
      throw new SignInFailure(
        untrusted ? 'certificate_untrusted' : 'provider_unreachable',
        `${what} failed: ${fetchFailureDetail(err)}`,
      );
    }
    if (GATEWAY_ERROR_STATUSES.has(response.status)) {
      throw new SignInFailure('provider_unreachable', `${what} failed (HTTP ${response.status})`);
    }
    return new Response(body.byteLength > 0 ? body : null, { status: response.status });
  }

  async discoverEndpoints(): Promise<OidcEndpoints> {
    if (this.endpoints) return this.endpoints;

    const url = `${this.config.issuerUrl}/.well-known/openid-configuration`;
    const response = await this.request('OIDC discovery', url);
    if (!response.ok) {
      throw new SignInFailure('provider_unreachable', `OIDC discovery failed (HTTP ${response.status})`);
    }

    const parsed = discoveryResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new SignInFailure(
        'provider_unreachable',
        'OIDC discovery response missing required fields (issuer, authorization_endpoint, token_endpoint, userinfo_endpoint, jwks_uri)',
      );
    }
    const body = parsed.data;
    // 'none' is never acceptable for ID tokens; RS256 is the OIDC Core default when the
    // provider does not advertise id_token_signing_alg_values_supported.
    const advertisedAlgs = (body.id_token_signing_alg_values_supported ?? []).filter(
      (alg) => alg !== 'none',
    );
    const idTokenSigningAlgs = advertisedAlgs.length > 0 ? advertisedAlgs : ['RS256'];
    this.endpoints = {
      issuer: body.issuer,
      authorizationEndpoint: body.authorization_endpoint,
      tokenEndpoint: body.token_endpoint,
      userinfoEndpoint: body.userinfo_endpoint,
      jwksUri: body.jwks_uri,
      endSessionEndpoint: body.end_session_endpoint ?? null,
      idTokenSigningAlgs,
    };
    return this.endpoints;
  }

  async getAuthorizationUrl(
    state: string,
    nonce: string,
    codeChallenge: string,
    prompt?: string,
  ): Promise<string> {
    const endpoints = await this.discoverEndpoints();
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      response_type: 'code',
      scope: 'openid profile email groups',
      state,
      nonce,
      // PKCE (RFC 7636, required by RFC 9700 even for confidential clients)
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    if (prompt) params.set('prompt', prompt);
    return `${endpoints.authorizationEndpoint}?${params.toString()}`;
  }

  /** Returns the RP-initiated logout URL, or null if the provider has no end_session_endpoint. */
  async getLogoutUrl(postLogoutRedirectUri: string, idTokenHint?: string): Promise<string | null> {
    const endpoints = await this.discoverEndpoints();
    if (!endpoints.endSessionEndpoint) return null;
    const params = new URLSearchParams({ post_logout_redirect_uri: postLogoutRedirectUri });
    if (idTokenHint) params.set('id_token_hint', idTokenHint);
    return `${endpoints.endSessionEndpoint}?${params.toString()}`;
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<OidcTokens> {
    const endpoints = await this.discoverEndpoints();

    const response = await this.request('OIDC token exchange', endpoints.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        code,
        code_verifier: codeVerifier,
      }),
    });

    if (!response.ok) {
      const refusal = tokenErrorSchema.safeParse(await response.json().catch(() => null)).data;
      const refused = response.status === 401 || (refusal !== undefined && CLIENT_REFUSED_ERRORS.has(refusal.error));
      const answer = refusal ? `: ${loggedOAuthError(refusal.error)}` : '';
      throw new SignInFailure(
        refused ? 'client_refused' : 'unexpected',
        `OIDC token exchange failed (HTTP ${response.status})${answer}`,
      );
    }

    const parsed = tokenResponseSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) {
      throw new SignInFailure('unexpected', 'OIDC token response missing required fields (access_token, id_token)');
    }
    return {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token ?? null,
      idToken: parsed.data.id_token,
    };
  }

  async getUserGroups(accessToken: string): Promise<string[]> {
    const endpoints = await this.discoverEndpoints();

    const response = await this.request('Userinfo request', endpoints.userinfoEndpoint, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw new Error(`Userinfo endpoint returned HTTP ${response.status}`);
    }

    // A parse error quotes the body, and a provider that signs its userinfo sends the claims as a JWT.
    const body: unknown = await response.json().catch(() => {
      throw new SignInFailure('unexpected', 'Userinfo response is not JSON');
    });
    return groupsFromClaim('userinfo', userinfoResponseSchema.parse(body).groups);
  }

  // jose reports a bad status and a body that is not JSON with the same generic code.
  private async downloadSigningKeys(url: string, init: RequestInit): Promise<Response> {
    const response = await this.request('OIDC signing key download', url, init);
    if (response.status !== 200) {
      throw new SignInFailure('unexpected', `OIDC signing key download failed (HTTP ${response.status})`);
    }
    await response.clone().json().catch(() => {
      throw new SignInFailure('unexpected', 'OIDC signing key download failed: the answer is not JSON');
    });
    return response;
  }

  /**
   * Verifies the ID token signature against the provider's JWKS and returns its claims.
   * Pins issuer, audience (client_id), and the signing algorithms advertised in the
   * discovery document, so the nonce check downstream binds to an authenticated document.
   * The remote JWK set is cached per client instance; jose handles refresh on key rotation.
   */
  async verifyIdToken(idToken: string): Promise<Record<string, unknown>> {
    const endpoints = await this.discoverEndpoints();
    if (!URL.canParse(endpoints.jwksUri)) {
      throw new SignInFailure('unexpected', 'OIDC signing key download failed: jwks_uri is not a URL');
    }
    this.jwks ??= createRemoteJWKSet(new URL(endpoints.jwksUri), {
      [customFetch]: (url: string, init: RequestInit) => this.downloadSigningKeys(url, init),
    });
    const { payload } = await jwtVerify(idToken, this.jwks, {
      issuer: endpoints.issuer,
      audience: this.config.clientId,
      algorithms: endpoints.idTokenSigningAlgs,
    });
    return payload;
  }
}
