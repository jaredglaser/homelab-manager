import { describe, it, expect, mock, afterEach, beforeEach, spyOn } from 'bun:test';
import { errors as joseErrors } from 'jose';
import {
  handleCallback,
  CLEAR_STATE_COOKIE,
  callbackGetHandler,
} from '@/lib/auth/callback-handler';
import type { CallbackHandlerDeps } from '@/lib/auth/callback-handler';
import { buildSessionCookie } from '@/lib/auth/session-cookie';
import { SignInFailure } from '@/lib/auth/sign-in-failure';
import type { SignInFailureReason } from '@/lib/auth/sign-in-failure';
import { mapGroupsToRole } from '@/lib/auth/role-mapper';
import type { OidcTokens, Role } from '@/lib/auth/types';
import type { UserRow } from '@/lib/database/repositories/user-repository';

const validState = 'state-abc123';
const validNonce = 'nonce-xyz789';
const validCodeVerifier = 'verifier-pqr456';

function makeTokens(overrides?: Partial<OidcTokens>): OidcTokens {
  return {
    accessToken: 'access-token-abc',
    refreshToken: 'refresh-token-xyz',
    idToken: 'eyJhbGciOiJSUzI1NiJ9.test.sig',
    ...overrides,
  };
}

function makeUser(overrides?: Partial<UserRow>): UserRow {
  return {
    id: 42,
    oidcSubject: 'sub-123',
    email: 'alice@example.com',
    name: 'Alice',
    role: 'viewer',
    oidcGroups: ['homelab-viewers'],
    lastLogin: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeIdTokenClaims(overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    sub: 'sub-123',
    email: 'alice@example.com',
    name: 'Alice',
    groups: [],
    nonce: validNonce,
    ...overrides,
  };
}

function encodedStateParam(state: string, nonce: string, codeVerifier: string = validCodeVerifier): string {
  return encodeURIComponent(JSON.stringify({ state, nonce, codeVerifier }));
}

function makeOidcClient(
  overrides?: Partial<CallbackHandlerDeps['oidcClient']>,
): CallbackHandlerDeps['oidcClient'] {
  return {
    exchangeCode: mock(async () => makeTokens()),
    getUserGroups: mock(async () => ['homelab-viewers']),
    verifyIdToken: mock(async () => makeIdTokenClaims()),
    ...overrides,
  };
}

function makeDeps(overrides?: Partial<CallbackHandlerDeps>): CallbackHandlerDeps {
  return {
    oidcClient: makeOidcClient(),
    mapGroupsToRole: mock(() => 'viewer' as Role | null),
    userRepo: {
      upsertFromOidc: mock(async () => makeUser()),
    },
    sessionManager: {
      createSession: mock(async () => 'raw-session-token-abc'),
    },
    roleMapping: {
      admin: 'homelab-admins',
      operator: 'homelab-operators',
      viewer: 'homelab-viewers',
    },
    isSecure: false,
    sessionTtlHours: 8,
    ...overrides,
  };
}

function validCookieHeader(): string {
  return `oidc_state=${encodedStateParam(validState, validNonce)}`;
}

describe('handleCallback', () => {
  describe('refused sign-ins', () => {
    const withClaims = (overrides: Record<string, unknown>) =>
      makeOidcClient({ verifyIdToken: mock(async () => makeIdTokenClaims(overrides)) });
    const cookieWithoutVerifier = `oidc_state=${encodeURIComponent(JSON.stringify({ state: validState, nonce: validNonce }))}`;

    const cases: {
      name: string;
      reason: SignInFailureReason;
      state?: string;
      cookie?: string;
      oidcClient?: CallbackHandlerDeps['oidcClient'];
    }[] = [
      { name: 'the state cookie has expired', reason: 'sign_in_expired', cookie: '' },
      { name: 'the state cookie is not valid JSON', reason: 'sign_in_expired', cookie: 'oidc_state=%7Bnot-valid-json%7D' },
      { name: 'the state cookie holds JSON of another shape', reason: 'sign_in_expired', cookie: 'oidc_state=null' },
      { name: 'the state cookie lacks a PKCE code verifier', reason: 'sign_in_expired', cookie: cookieWithoutVerifier },
      { name: 'the state is forged or from an earlier tab', reason: 'sign_in_expired', state: 'different-state' },
      { name: 'the nonce differs', reason: 'unexpected', oidcClient: withClaims({ nonce: 'wrong-nonce' }) },
      { name: 'the nonce is missing', reason: 'unexpected', oidcClient: withClaims({ nonce: undefined }) },
      { name: 'the sub claim is missing', reason: 'unexpected', oidcClient: withClaims({ sub: undefined }) },
      { name: 'the sub claim is empty', reason: 'unexpected', oidcClient: withClaims({ sub: '' }) },
      { name: 'the email claim is missing', reason: 'unexpected', oidcClient: withClaims({ email: undefined }) },
      { name: 'the email claim is empty', reason: 'unexpected', oidcClient: withClaims({ email: '' }) },
    ];

    it.each(cases)('signs nobody in when $name', async ({ reason, state, cookie, oidcClient }) => {
      const deps = makeDeps(oidcClient && { oidcClient });

      const failure = await handleCallback(
        deps, 'auth-code', state ?? validState, cookie ?? validCookieHeader(), null, null,
      ).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(SignInFailure);
      expect((failure as SignInFailure).reason).toBe(reason);
      expect(deps.userRepo.upsertFromOidc).not.toHaveBeenCalled();
      expect(deps.sessionManager.createSession).not.toHaveBeenCalled();
      if (reason === 'sign_in_expired') expect(deps.oidcClient.exchangeCode).not.toHaveBeenCalled();
    });

    it('signs nobody in when the ID token is not verified', async () => {
      const refusal = new Error('signature verification failed');
      const deps = makeDeps({ oidcClient: makeOidcClient({ verifyIdToken: mock(() => Promise.reject(refusal)) }) });

      const failure = await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null).catch(
        (err: unknown) => err,
      );
      expect(failure).toBe(refusal);
      expect(deps.userRepo.upsertFromOidc).not.toHaveBeenCalled();
      expect(deps.sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('finds the state cookie among other cookies', async () => {
      const cookieHeader = `other=value; ${validCookieHeader()}; another=abc`;
      const response = await handleCallback(makeDeps(), 'auth-code', validState, cookieHeader, null, null);
      expect(response.headers.get('Location')).toBe('/');
    });
  });

  describe('role mapping', () => {
    let warn: ReturnType<typeof spyOn<Console, 'warn'>>;
    beforeEach(() => {
      warn = spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());

    it('logs the groups that arrived and the expected ones, without the e-mail address or a token', async () => {
      const deps = makeDeps({
        mapGroupsToRole,
        oidcClient: makeOidcClient({
          getUserGroups: mock(async () => ['homelab_admins']),
          verifyIdToken: mock(async () => makeIdTokenClaims({ groups: ['homelab_admins', { not: 'a name' }] })),
        }),
      });
      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);
      expect(warn.mock.calls).toEqual([[
        'Sign-in refused: no matching group. Received: homelab_admins. Expected one of: homelab-admins, homelab-operators, homelab-viewers.',
      ]]);
    });

    it('says in the log that a groups claim is not a list, and gives no access for it', async () => {
      const deps = makeDeps({
        mapGroupsToRole,
        oidcClient: makeOidcClient({
          getUserGroups: mock(async () => []),
          verifyIdToken: mock(async () => makeIdTokenClaims({ groups: 'homelab-admins' })),
        }),
      });
      const response = await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);
      expect(response.headers.get('Location')).toBe('/denied');
      expect(warn.mock.calls[0]).toEqual([
        '[auth/callback] The groups claim in the ID token is not a list, so it was ignored.',
      ]);
    });

    it('does not call sessionManager when role is null', async () => {
      const deps = makeDeps({ mapGroupsToRole: mock(() => null) });
      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);
      expect(deps.sessionManager.createSession).not.toHaveBeenCalled();
    });

    it('redirects to /denied when no role maps to user groups', async () => {
      const deps = makeDeps({
        mapGroupsToRole: mock(() => null),
      });
      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/denied');
    });

    it('sets oidc_state clear cookie when redirecting to /denied', async () => {
      const deps = makeDeps({
        mapGroupsToRole: mock(() => null),
      });
      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );
      expect(CLEAR_STATE_COOKIE).toContain('oidc_state=');
      expect(CLEAR_STATE_COOKIE).toContain('Max-Age=0');
      expect(CLEAR_STATE_COOKIE).toContain('Path=/api/auth');
      expect(response.status).toBe(302);
    });
  });

  describe('successful login', () => {
    it('redirects to / on success', async () => {
      const deps = makeDeps();
      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/');
    });

    it('calls sessionManager.createSession on successful auth', async () => {
      const deps = makeDeps();
      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);
      expect(deps.sessionManager.createSession).toHaveBeenCalledTimes(1);
    });

    it('passes the stored code verifier to exchangeCode', async () => {
      const deps = makeDeps();
      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);
      expect(deps.oidcClient.exchangeCode).toHaveBeenCalledTimes(1);
      const [code, codeVerifier] = (deps.oidcClient.exchangeCode as ReturnType<typeof mock>).mock
        .calls[0] as [string, string];
      expect(code).toBe('auth-code');
      expect(codeVerifier).toBe(validCodeVerifier);
    });

    it('passes only the id_token to createSession, never access or refresh tokens', async () => {
      const tokens = makeTokens();
      const deps = makeDeps({
        oidcClient: makeOidcClient({
          exchangeCode: mock(async () => tokens),
        }),
      });

      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);

      const [, sessionToken] = (
        deps.sessionManager.createSession as ReturnType<typeof mock>
      ).mock.calls[0] as [number, string, string | null, string | null];
      expect(sessionToken).toBe(tokens.idToken);
    });
  });

  describe('session cookie on success', () => {
    // Happy-DOM hides Set-Cookie on Response (browser forbidden response
    // header), so cookie attribute assertions live in session-cookie.test.ts.
    // These tests exercise the secure and TTL deps through the success path.
    it('succeeds with isSecure=true and a custom TTL', async () => {
      const deps = makeDeps({ isSecure: true, sessionTtlHours: 2 });
      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/');
    });

    it('builds the session cookie with Max-Age derived from sessionTtlHours', () => {
      // 8 hours * 3600 = 28800 seconds, the same conversion handleCallback applies.
      const cookie = buildSessionCookie('raw-session-token-abc', false, 8 * 3600);
      expect(cookie).toMatch(/^session=/);
      expect(cookie).toContain('Max-Age=28800');
    });
  });

  describe('CLEAR_STATE_COOKIE constant', () => {
    it('clears the oidc_state cookie with Max-Age=0', () => {
      expect(CLEAR_STATE_COOKIE).toContain('oidc_state=');
      expect(CLEAR_STATE_COOKIE).toContain('Max-Age=0');
      expect(CLEAR_STATE_COOKIE).toContain('Path=/api/auth');
      expect(CLEAR_STATE_COOKIE).toContain('HttpOnly');
    });
  });

  describe('group merging', () => {
    it('merges groups from userinfo and id_token, deduplicating', async () => {
      const deps = makeDeps({
        oidcClient: makeOidcClient({
          getUserGroups: mock(async () => ['group-a', 'group-b']),
          verifyIdToken: mock(async () =>
            makeIdTokenClaims({ groups: ['group-b', 'group-c'] }),
          ),
        }),
        mapGroupsToRole: mock((groups: string[]) => {
          if (
            groups.includes('group-a') &&
            groups.includes('group-b') &&
            groups.includes('group-c') &&
            groups.filter((g) => g === 'group-b').length === 1
          ) {
            return 'viewer';
          }
          return null;
        }),
      });

      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );

      expect(deps.mapGroupsToRole).toHaveBeenCalledTimes(1);
      const calledGroups = (deps.mapGroupsToRole as ReturnType<typeof mock>).mock
        .calls[0][0] as string[];
      expect(calledGroups).toContain('group-a');
      expect(calledGroups).toContain('group-b');
      expect(calledGroups).toContain('group-c');
      expect(calledGroups.filter((g) => g === 'group-b')).toHaveLength(1);
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/');
    });

    it('handles empty id_token groups gracefully', async () => {
      const deps = makeDeps({
        oidcClient: makeOidcClient({
          verifyIdToken: mock(async () => makeIdTokenClaims({ groups: undefined })),
        }),
      });

      const response = await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        null,
        null,
      );

      expect(response.status).toBe(302);
    });
  });

  describe('user upsert', () => {
    it('passes correct user info extracted from id_token claims to upsertFromOidc', async () => {
      const claims = makeIdTokenClaims({
        sub: 'user-subject-456',
        email: 'bob@example.com',
        name: 'Bob Smith',
        groups: [],
      });
      const deps = makeDeps({
        oidcClient: makeOidcClient({
          verifyIdToken: mock(async () => claims),
        }),
        mapGroupsToRole: mock(() => 'admin' as Role | null),
      });

      await handleCallback(deps, 'auth-code', validState, validCookieHeader(), null, null);

      expect(deps.userRepo.upsertFromOidc).toHaveBeenCalledTimes(1);
      const callArg = (deps.userRepo.upsertFromOidc as ReturnType<typeof mock>).mock
        .calls[0][0] as Record<string, unknown>;
      expect(callArg.oidcSubject).toBe('user-subject-456');
      expect(callArg.email).toBe('bob@example.com');
      expect(callArg.name).toBe('Bob Smith');
      expect(callArg.role).toBe('admin');
    });

    it('passes ipAddress and userAgent to createSession', async () => {
      const deps = makeDeps();
      await handleCallback(
        deps,
        'auth-code',
        validState,
        validCookieHeader(),
        '10.0.0.1',
        'TestAgent/1.0',
      );

      expect(deps.sessionManager.createSession).toHaveBeenCalledTimes(1);
      const [, , ipAddress, userAgent] = (
        deps.sessionManager.createSession as ReturnType<typeof mock>
      ).mock.calls[0] as [number, string, string | null, string | null];
      expect(ipAddress).toBe('10.0.0.1');
      expect(userAgent).toBe('TestAgent/1.0');
    });
  });
});

function makeRouteRequest(url: string): Request {
  return new Request(url);
}

describe('callbackGetHandler', () => {
  const originalEnv = { ...process.env };
  let logged: ReturnType<typeof spyOn<Console, 'error'>>;

  beforeEach(() => {
    logged = spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.AUTH_DISABLED;
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'https://homelab.example.com/api/auth/callback';
  });

  afterEach(() => {
    logged.mockRestore();
    process.env = { ...originalEnv };
  });

  it('redirects to / when auth is disabled', async () => {
    process.env.AUTH_DISABLED = 'true';
    const response = await callbackGetHandler({ request: makeRouteRequest('http://localhost/api/auth/callback') });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/');
  });

  it.each(['state=xyz', 'code=abc'])('returns to the sign-in page when the answer holds only %s', async (query) => {
    const response = await callbackGetHandler({ request: makeRouteRequest(`http://localhost/api/auth/callback?${query}`) });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?error=unexpected');
  });

  describe('with an error from the provider', () => {
    const httpRefusal = "Redirect URL is using an insecure protocol, http is only allowed for hosts with suffix 'localhost'.";
    const denied = 'The sign-in was cancelled at the provider, or the provider does not allow this user (access_denied).';
    const otherCause = "The sign-in provider refused the sign-in: server_error. The provider's own log may say why.";
    const httpCause =
      'The sign-in provider does not accept a callback address that starts with http:// (invalid_request). '
      + 'Serve the app over https://, then use that address in OIDC_REDIRECT_URI and as the callback URL at the provider. '
      + 'See "Callback URL with http://" in the self-hosting guide.';
    const privateText =
      'jane@site.test code=483920 state=xyz secret=my-secret eyJhbGciOiJSUzI1NiJ9.e30.sig\r\n[auth/callback] Forged line\u2028';

    it.each([
      ['names a refused http address', 'invalid_request', httpRefusal, httpCause],
      ['quotes nothing around a cause it knows', 'invalid_request', `${privateText}${httpRefusal}${privateText.repeat(500)}`, httpCause],
      ['says that a sign-in was cancelled or not allowed', 'access_denied', privateText, denied],
      ['quotes nothing from a text it does not know', 'server_error', privateText, otherCause],
      ['needs no text', 'server_error', undefined, otherCause],
      [
        'does not quote a code that is not in the standard',
        privateText,
        undefined,
        "The sign-in provider refused the sign-in: an error code that is not in the standard. The provider's own log may say why.",
      ],
    ])('%s', async (_name, error, description, cause) => {
      process.env.OIDC_REDIRECT_URI = 'http://homelab.example.com/api/auth/callback';
      const query = new URLSearchParams({ state: 'xyz', error, ...(description !== undefined && { error_description: description }) });
      const response = await callbackGetHandler({ request: makeRouteRequest(`http://localhost/api/auth/callback?${query}`) });
      expect(response.headers.get('Location')).toBe('/login?error=unexpected');
      expect(logged.mock.calls).toEqual([[`[auth/callback] Sign-in failed: ${cause}`]]);
    });

    it('does not blame an https address for a link that claims http was refused', async () => {
      const query = new URLSearchParams({ state: 'xyz', error: 'server_error', error_description: httpRefusal });
      await callbackGetHandler({ request: makeRouteRequest(`http://localhost/api/auth/callback?${query}`) });
      expect(logged.mock.calls).toEqual([[`[auth/callback] Sign-in failed: ${otherCause}`]]);
    });
  });

  it('returns to the sign-in page when the OIDC settings do not load', async () => {
    delete process.env.OIDC_ISSUER_URL;
    const response = await callbackGetHandler({ request: makeRouteRequest('http://localhost/api/auth/callback?code=abc&state=xyz') });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?error=unexpected');
  });

  describe('with an answer from the provider', () => {
    const oidcConfigs: unknown[] = [];
    const repoPools: unknown[] = [];
    const pool = { tag: 'pool' };
    let oidc: CallbackHandlerDeps['oidcClient'];
    const upsertFromOidc = mock(() => Promise.resolve(makeUser({ id: 7, role: 'operator' })));
    const createSession = mock(() => Promise.resolve('raw-session-token-xyz'));

    beforeEach(() => {
      oidcConfigs.length = 0;
      repoPools.length = 0;
      upsertFromOidc.mockClear();
      createSession.mockClear();
      void mock.module('@/lib/auth/oidc-client', () => ({
        OidcClient: function OidcClient(config: unknown) {
          oidcConfigs.push(config);
          return oidc;
        },
      }));
      void mock.module('@/lib/auth/oidc-secrets', () => ({ getOidcClientSecret: () => Promise.resolve('secret-from-store') }));
      void mock.module('@/lib/clients/database-client', () => ({
        databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => pool }) },
      }));
      void mock.module('@/lib/database/repositories/user-repository', () => ({
        UserRepository: function UserRepository(p: unknown) {
          repoPools.push(p);
          return { upsertFromOidc };
        },
      }));
      void mock.module('@/lib/auth/session-manager', () => ({ buildSessionManager: () => Promise.resolve({ createSession }) }));
    });

    function answer(state = validState): Promise<Response> {
      const headers: Record<string, string> = {
        cookie: validCookieHeader(),
        'x-forwarded-for': '203.0.113.7, 10.0.0.1',
        'user-agent': 'test-agent',
      };
      // Happy-DOM's Request and Headers drop the `cookie` header, so the handler gets a request object of its own.
      return callbackGetHandler({
        request: {
          url: `https://homelab.example.com/api/auth/callback?code=auth-code&state=${state}`,
          headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
        } as unknown as Request,
      });
    }

    it('signs the user in through the configured OIDC client, user store and session manager', async () => {
      oidc = makeOidcClient({ getUserGroups: mock(() => Promise.resolve(['homelab-operators'])) });
      const response = await answer();

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/');
      expect(oidcConfigs).toEqual([
        {
          issuerUrl: 'https://pocketid.example.com',
          clientId: 'homelab-manager',
          clientSecret: 'secret-from-store',
          redirectUri: 'https://homelab.example.com/api/auth/callback',
        },
      ]);
      expect(oidc.exchangeCode).toHaveBeenCalledWith('auth-code', validCodeVerifier);
      expect(repoPools).toEqual([pool]);
      expect(upsertFromOidc).toHaveBeenCalledWith({
        oidcSubject: 'sub-123',
        email: 'alice@example.com',
        name: 'Alice',
        role: 'operator',
        groups: ['homelab-operators'],
      });
      expect(createSession).toHaveBeenCalledWith(7, makeTokens().idToken, '203.0.113.7', 'test-agent');
    });

    it('returns to the sign-in page with the reason when the provider refuses the client', async () => {
      oidc = makeOidcClient({
        exchangeCode: mock(() => Promise.reject(new SignInFailure('client_refused', 'refused'))),
      });
      const response = await answer();
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?error=client_refused');
      expect(createSession).not.toHaveBeenCalled();
    });

    it('returns to the sign-in page when the sign-in was started again in another tab', async () => {
      oidc = makeOidcClient();
      const response = await answer('state-of-the-first-tab');
      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?error=sign_in_expired');
      expect(createSession).not.toHaveBeenCalled();
    });

    it('logs why an ID token was refused, without its claims', async () => {
      oidc = makeOidcClient({
        verifyIdToken: mock(() =>
          Promise.reject(new joseErrors.JWTClaimValidationFailed('unexpected "iss" claim value', makeIdTokenClaims(), 'iss')),
        ),
      });
      const response = await answer();
      expect(response.headers.get('Location')).toBe('/login?error=unexpected');
      expect(createSession).not.toHaveBeenCalled();
      const log = logged.mock.calls.flat().map((arg) => Bun.inspect(arg)).join('\n');
      expect(log).toContain('JWTClaimValidationFailed (ERR_JWT_CLAIM_VALIDATION_FAILED, claim iss)');
      expect(log).not.toContain('alice@example.com');
    });
  });
});
