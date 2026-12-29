import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { SYNTHETIC_ADMIN } from '@/lib/auth/types';
import type { AuthenticatedSession, AuthUser } from '@/lib/auth/types';
import { withStartContext } from '@/lib/test/start-context';
import { mockModule } from '@/lib/test/mock-module';

// Test the auth-enabled paths in auth.functions: sessionReadMiddleware and getRoleMapping.
// A separate file from auth.functions.test.ts is needed because that file mocks
// isAuthDisabled as () => true globally, while these tests need the auth-enabled path.

// getRequest() requires H3 AsyncLocalStorage context; mock it to return a controllable request.
const mockGetRequest = mock(() => ({
  headers: { get: (_name: string) => null as string | null },
}));

mockModule<typeof import('@tanstack/start-server-core')>('@tanstack/start-server-core', (real) => ({ ...real, 
  getRequest: mockGetRequest,
}));

const mockValidateSession = mock(async (_token: string) => null as AuthenticatedSession | null);
mockModule<typeof import('@/lib/auth/session-manager')>('@/lib/auth/session-manager', (real) => ({ ...real, 
  buildSessionManager: mock(async () => ({ validateSession: mockValidateSession })),
  resetSessionManagerState: () => {},
  SessionManager: function SessionManager() {},
}));

const mockLoadAuthConfig = mock(() => ({
  issuerUrl: 'https://pocketid.example.com',
  clientId: 'homelab-manager',
  redirectUri: 'http://localhost/callback',
  sessionTtlHours: 8,
  roleMapping: { admin: 'my-admins', operator: 'my-ops', viewer: 'my-viewers' },
}));

mockModule<typeof import('@/lib/config/auth-config')>('@/lib/config/auth-config', (real) => ({ ...real, 
  isAuthDisabled: () => false,
  loadAuthConfig: mockLoadAuthConfig,
  // http redirect URI above -> plain "session" name is the active one.
  isSecureCookie: () => false,
}));

mockModule<typeof import('@/middleware/auth-middleware')>('@/middleware/auth-middleware', (real) => ({ ...real, 
  authMiddleware: {
    options: {
      type: 'function',
      client: async ({ next, sendContext }: { next: (opts: { sendContext: unknown }) => unknown; sendContext: unknown }) => {
        return next({ sendContext: { ...(sendContext as Record<string, unknown>), user: SYNTHETIC_ADMIN } });
      },
      server: async ({ next, context }: { next: (opts: { context: unknown }) => unknown; context: unknown }) => {
        return next({ context: { ...(context as Record<string, unknown>), user: SYNTHETIC_ADMIN } });
      },
    },
  },
  AuthError: class AuthError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = 'AuthError';
    }
  },
}));

// Exercised through the real resolver (mocking only getRequest and session-manager), not a mock of
// '@/lib/auth/resolve-user' itself, which would leak across files and break resolve-user.test.ts.
describe('sessionReadMiddleware (auth enabled)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockGetRequest.mockClear();
    mockValidateSession.mockClear();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('passes sessionUser: null when no session cookie is present', async () => {
    // getRequest() returns headers with get() returning null (no cookie)
    mockGetRequest.mockImplementation(() => ({
      headers: { get: (_name: string) => null as string | null },
    }));

    const { sessionReadMiddleware } = await import('@/data/auth.functions');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serverHandler = (sessionReadMiddleware as any).options.server as (
      args: unknown,
    ) => Promise<unknown>;

    let capturedContext: Record<string, unknown> = {};
    const nextFn = mock(({ context }: { context: Record<string, unknown> }) => {
      capturedContext = context;
      return Promise.resolve('next-result');
    });

    await serverHandler({ next: nextFn, context: {} });

    expect(nextFn).toHaveBeenCalledTimes(1);
    expect(capturedContext.sessionUser).toBeNull();
  });

  it('passes sessionUser: null when session token is invalid', async () => {
    mockGetRequest.mockImplementation(() => ({
      headers: { get: (name: string) => (name === 'cookie' ? 'session=bad-token' : null) },
    }));
    mockValidateSession.mockImplementation(async () => null);

    const { sessionReadMiddleware } = await import('@/data/auth.functions');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serverHandler = (sessionReadMiddleware as any).options.server as (
      args: unknown,
    ) => Promise<unknown>;

    let capturedContext: Record<string, unknown> = {};
    const nextFn = mock(({ context }: { context: Record<string, unknown> }) => {
      capturedContext = context;
      return Promise.resolve();
    });

    await serverHandler({ next: nextFn, context: {} });

    expect(mockValidateSession).toHaveBeenCalledWith('bad-token');
    expect(capturedContext.sessionUser).toBeNull();
  });

  it('passes sessionUser: AuthUser when session token is valid', async () => {
    const user: AuthUser = { id: 1, email: 'alice@example.com', name: 'Alice', role: 'admin' };
    mockGetRequest.mockImplementation(() => ({
      headers: { get: (name: string) => (name === 'cookie' ? 'session=valid-token' : null) },
    }));
    mockValidateSession.mockImplementation(async () => ({ user, session: { id: 'hashed-id', expiresAt: new Date('2099-01-01T00:00:00Z') } }));

    const { sessionReadMiddleware } = await import('@/data/auth.functions');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const serverHandler = (sessionReadMiddleware as any).options.server as (
      args: unknown,
    ) => Promise<unknown>;

    let capturedContext: Record<string, unknown> = {};
    const nextFn = mock(({ context }: { context: Record<string, unknown> }) => {
      capturedContext = context;
      return Promise.resolve();
    });

    await serverHandler({ next: nextFn, context: {} });

    expect(mockValidateSession).toHaveBeenCalledWith('valid-token');
    expect(capturedContext.sessionUser).toEqual(user);
  });
});

describe('getRoleMapping (auth enabled)', () => {
  beforeEach(() => {
    mockLoadAuthConfig.mockClear();
  });

  it('calls loadAuthConfig to read role mapping when auth is enabled', async () => {
    const { getRoleMapping } = await import('@/data/auth.functions');
    await withStartContext(() => getRoleMapping({}));
    // createServerFn() wraps do not return handler values in test context;
    // verify delegation by asserting on mock call counts.
    expect(mockLoadAuthConfig).toHaveBeenCalledTimes(1);
  });
});
