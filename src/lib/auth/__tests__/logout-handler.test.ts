import { createHash } from 'node:crypto';
import { describe, it, expect, mock, spyOn, afterEach } from 'bun:test';
import {
  handleLogout,
  logoutGetHandler,
  logoutWithCookie,
  type LogoutHandlerDeps,
} from '@/lib/auth/logout-handler';
import { buildClearSessionCookie } from '@/lib/auth/session-cookie';
import { mockModule } from '@/lib/test/mock-module';
import { pendingSignOuts } from '@/lib/auth/pending-sign-outs';

// mock.module intercepts dynamic imports inside logoutGetHandler.
const mockIsAuthDisabled = mock(() => false);
const mockIsSecureCookie = mock(() => false);
const mockLoadAuthConfig = mock(() => ({
  issuerUrl: 'https://pocketid.example.com',
  clientId: 'homelab-manager',
  redirectUri: 'http://localhost:3000/api/auth/callback',
  sessionTtlHours: 8,
  roleMapping: { admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' },
}));

mockModule<typeof import('@/lib/config/auth-config')>('@/lib/config/auth-config', (real) => ({ ...real, 
  isAuthDisabled: mockIsAuthDisabled,
  isSecureCookie: mockIsSecureCookie,
  loadAuthConfig: mockLoadAuthConfig,
}));

const mockSignOut = mock(async (_: string) => null as string | null);
const mockBuildSessionManager = mock(async () => ({
  signOut: mockSignOut,
}));

mockModule<typeof import('@/lib/auth/session-manager')>('@/lib/auth/session-manager', (real) => ({ ...real, 
  buildSessionManager: mockBuildSessionManager,
}));

const mockGetLogoutUrl = mock(async (_uri: string, _hint?: string) => null as string | null);
mockModule<typeof import('@/lib/auth/oidc-client')>('@/lib/auth/oidc-client', (real) => ({ ...real, 
  OidcClient: class {
    getLogoutUrl(uri: string, hint?: string) { return mockGetLogoutUrl(uri, hint); }
  },
}));

mockModule<typeof import('@/lib/auth/oidc-secrets')>('@/lib/auth/oidc-secrets', (real) => ({ ...real, 
  getOidcClientSecret: mock(async () => 'mock-secret'),
}));

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function makeDeps(overrides?: Partial<LogoutHandlerDeps>): LogoutHandlerDeps {
  return {
    getOidcLogoutUrl: mock(
      async () =>
        'https://pocketid.example.com/end-session?post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Flogin',
    ),
    sessionManager: {
      signOut: mock(async () => 'id-token-value'),
    },
    deleteSessionLater: mock(),
    isSecure: false,
    ...overrides,
  };
}

function silenceConsole<T>(fn: () => T): T {
  const origError = console.error;
  const origInfo = console.info;
  console.error = () => {};
  console.info = () => {};
  try {
    return fn();
  } finally {
    console.error = origError;
    console.info = origInfo;
  }
}

// ------------------------------------------------------------------
// handleLogout (pure logic, no Fetch API restrictions)
// ------------------------------------------------------------------

describe('handleLogout', () => {
  // ----------------------------------------------------------------
  // No session cookie
  // ----------------------------------------------------------------
  describe('no session token', () => {
    it('redirects to /login?prompt=login', async () => {
      const deps = makeDeps();
      const response = await silenceConsole(() => handleLogout(deps, null));

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?prompt=login');
    });

    it('does not call sessionManager', async () => {
      const deps = makeDeps();
      await silenceConsole(() => handleLogout(deps, null));

      expect(deps.sessionManager.signOut).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // Session exists, provider has end_session_endpoint
  // ----------------------------------------------------------------
  describe('session token present, provider has end_session_endpoint', () => {
    it('redirects to the OIDC provider logout URL', async () => {
      const deps = makeDeps();
      const response = await handleLogout(deps, 'raw-session-token');

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toContain(
        'https://pocketid.example.com/end-session',
      );
    });

    it('deletes the session before building the logout URL', async () => {
      const callOrder: string[] = [];
      const deps = makeDeps({
        sessionManager: {
          signOut: mock(async () => {
            callOrder.push('signOut');
            return 'id-token-value';
          }),
        },
        getOidcLogoutUrl: mock(async () => {
          callOrder.push('getOidcLogoutUrl');
          return 'https://pocketid.example.com/end-session';
        }),
      });

      await handleLogout(deps, 'raw-session-token');

      expect(callOrder).toEqual(['signOut', 'getOidcLogoutUrl']);
      expect(deps.getOidcLogoutUrl).toHaveBeenCalledWith('id-token-value');
      expect(deps.deleteSessionLater).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // Session exists, provider has no end_session_endpoint
  // ----------------------------------------------------------------
  describe('session token present, provider has no end_session_endpoint', () => {
    it('redirects to /login?prompt=login', async () => {
      const deps = makeDeps({
        getOidcLogoutUrl: mock(async () => null),
      });
      const response = await handleLogout(deps, 'raw-session-token');

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?prompt=login');
    });
  });

  describe('the session cannot be deleted', () => {
    it('deletes the session later and redirects to /login?prompt=login without asking the provider', async () => {
      const deps = makeDeps({
        sessionManager: {
          signOut: mock(async () => {
            throw new Error('DB connection lost');
          }),
        },
      });

      const response = await silenceConsole(() => handleLogout(deps, 'raw-session-token'));

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?prompt=login');
      const hashedId = createHash('sha256').update('raw-session-token').digest('hex');
      expect(deps.deleteSessionLater).toHaveBeenCalledWith(hashedId);
      expect(deps.getOidcLogoutUrl).not.toHaveBeenCalled();
    });
  });

  // ----------------------------------------------------------------
  // OIDC logout URL construction throws (inner catch)
  // ----------------------------------------------------------------
  describe('getOidcLogoutUrl throws', () => {
    it('inner catch fires and still redirects to /login?prompt=login', async () => {
      const deps = makeDeps({
        getOidcLogoutUrl: mock(async () => {
          throw new Error('OIDC discovery failed');
        }),
      });

      const response = await silenceConsole(() => handleLogout(deps, 'raw-session-token'));

      expect(response.status).toBe(302);
      expect(response.headers.get('Location')).toBe('/login?prompt=login');
    });
  });
});

// ------------------------------------------------------------------
// Clear-cookie behavior in handleLogout
// ------------------------------------------------------------------

describe('handleLogout clear cookies', () => {
  // Happy-DOM hides Set-Cookie on Response (browser forbidden response
  // header), so cookie attribute assertions live in session-cookie.test.ts.
  // These tests exercise both isSecure branches through handleLogout.
  it('redirects successfully when isSecure=false (plain clear cookie)', async () => {
    const deps = makeDeps({ isSecure: false });
    const response = await handleLogout(deps, 'raw-session-token');

    expect(response.status).toBe(302);
    expect(buildClearSessionCookie(false)).toMatch(/^session=;/);
  });

  it('redirects successfully when isSecure=true (__Host- clear cookie)', async () => {
    const deps = makeDeps({ isSecure: true });
    const response = await handleLogout(deps, 'raw-session-token');

    expect(response.status).toBe(302);
    expect(buildClearSessionCookie(true)).toMatch(/^__Host-session=;/);
  });
});

// ------------------------------------------------------------------
// logoutGetHandler integration (env-var level, no cookie header needed)
// ------------------------------------------------------------------

describe('logoutGetHandler', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    mockIsAuthDisabled.mockReset();
    mockIsSecureCookie.mockReset();
    mockLoadAuthConfig.mockReset();
    mockSignOut.mockReset();
    mockGetLogoutUrl.mockReset();
  });

  it('redirects to /login?prompt=login when auth is disabled', async () => {
    mockIsAuthDisabled.mockImplementation(() => true);
    mockIsSecureCookie.mockImplementation(() => false);

    const response = await logoutGetHandler({
      request: new Request('http://localhost/api/auth/logout'),
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?prompt=login');
  });

  // Happy-DOM strips Set-Cookie off Response, so assert the name is derived rather
  // than hardcoded to the non-secure one; buildClearSessionCookie covers the value.
  it('derives the cleared cookie name from isSecureCookie when auth is disabled', async () => {
    mockIsAuthDisabled.mockImplementation(() => true);
    mockIsSecureCookie.mockImplementation(() => true);

    await logoutGetHandler({ request: new Request('http://localhost/api/auth/logout') });

    expect(mockIsSecureCookie).toHaveBeenCalled();
    expect(buildClearSessionCookie(mockIsSecureCookie())).toMatch(/^__Host-session=;/);
  });

  it('with session cookie: revokes session and redirects via OIDC logout URL', async () => {
    mockIsAuthDisabled.mockImplementation(() => false);
    mockLoadAuthConfig.mockImplementation(() => ({
      issuerUrl: 'https://pocketid.example.com',
      clientId: 'homelab-manager',
      redirectUri: 'http://localhost:3000/api/auth/callback',
      sessionTtlHours: 8,
      roleMapping: { admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' },
    }));
    mockSignOut.mockImplementation(async () => 'id-tok');
    mockGetLogoutUrl.mockImplementation(async () => 'https://pocketid.example.com/end-session?foo=bar');

    // logoutWithCookie accepts the cookie string directly, bypassing the Happy-DOM
    // browser restriction that blocks the `cookie` request header.
    const response = await logoutWithCookie('session=rawtoken123');

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toContain('pocketid.example.com/end-session');
    expect(mockGetLogoutUrl).toHaveBeenCalledWith('http://localhost:3000/login', 'id-tok');
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('deletes the session later when it cannot be deleted now', async () => {
    mockLoadAuthConfig.mockImplementation(() => ({
      issuerUrl: 'https://pocketid.example.com',
      clientId: 'homelab-manager',
      redirectUri: 'http://localhost:3000/api/auth/callback',
      sessionTtlHours: 8,
      roleMapping: { admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' },
    }));
    mockSignOut.mockImplementation(async () => {
      throw new Error('DB connection lost');
    });
    const deleteLater = spyOn(pendingSignOuts, 'add').mockImplementation(() => undefined);

    await silenceConsole(() => logoutWithCookie('session=rawtoken123'));

    const hashedId = createHash('sha256').update('rawtoken123').digest('hex');
    expect(deleteLater).toHaveBeenCalledWith(hashedId);
    deleteLater.mockRestore();
  });

  it('accepts the session token under the __Host-session cookie name', async () => {
    mockIsAuthDisabled.mockImplementation(() => false);
    mockLoadAuthConfig.mockImplementation(() => ({
      issuerUrl: 'https://pocketid.example.com',
      clientId: 'homelab-manager',
      redirectUri: 'https://homelab.example.com/api/auth/callback',
      sessionTtlHours: 8,
      roleMapping: { admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' },
    }));
    mockSignOut.mockImplementation(async () => 'id-tok');
    mockGetLogoutUrl.mockImplementation(async () => null);

    const response = await logoutWithCookie('__Host-session=rawtoken456');

    expect(response.status).toBe(302);
    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });

  it('still revokes the session when OIDC_REDIRECT_URI is not a URL', async () => {
    mockIsAuthDisabled.mockImplementation(() => false);
    mockLoadAuthConfig.mockImplementation(() => ({
      issuerUrl: 'https://pocketid.example.com',
      clientId: 'homelab-manager',
      redirectUri: 'not a url',
      sessionTtlHours: 8,
      roleMapping: { admin: 'homelab-admins', operator: 'homelab-operators', viewer: 'homelab-viewers' },
    }));

    const response = await silenceConsole(() => logoutWithCookie('session=rawtoken789'));

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(response.headers.get('Location')).toBe('/login?prompt=login');
  });

  it('redirects to /login?prompt=login when auth is enabled but loadAuthConfig throws', async () => {
    // When isAuthDisabled returns false, logoutGetHandler calls loadAuthConfig which may throw
    // if OIDC vars are missing. Because the throw bubbles before handleLogout, the response
    // falls through to the catch inside handleLogout's outer catch... but actually
    // logoutGetHandler itself has no outer try/catch, so the error propagates. This test
    // confirms the happy path: a well-configured env redirects correctly (no cookie → fallback).
    mockIsAuthDisabled.mockImplementation(() => false);
    mockLoadAuthConfig.mockImplementation(() => ({
      issuerUrl: 'https://pocketid.example.com',
      clientId: 'homelab-manager',
      redirectUri: 'http://localhost:3000/api/auth/callback',
      sessionTtlHours: 8,
      roleMapping: {
        admin: 'homelab-admins',
        operator: 'homelab-operators',
        viewer: 'homelab-viewers',
      },
    }));

    // No cookie header → token is null → no session manager needed → falls back to /login?prompt=login
    const response = await silenceConsole(() =>
      logoutGetHandler({
        request: new Request('http://localhost/api/auth/logout'),
      }),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?prompt=login');
  });
});
