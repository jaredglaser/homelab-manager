import type { OidcTokens, Role, RoleMappingConfig } from '@/lib/auth/types';
import type { UserRow } from '@/lib/database/repositories/user-repository';
import { buildSessionCookie } from '@/lib/auth/session-cookie';
import { SignInFailure } from '@/lib/auth/sign-in-failure';
import { groupsFromClaim, noMatchingGroupLog, refusedByProviderLog, signInFailedResponse } from '@/lib/auth/sign-in-log';
import { z } from 'zod';

export interface CallbackOidcClient {
  exchangeCode(code: string, codeVerifier: string): Promise<OidcTokens>;
  getUserGroups(accessToken: string): Promise<string[]>;
  verifyIdToken(idToken: string): Promise<Record<string, unknown>>;
}

export interface CallbackUserRepo {
  upsertFromOidc(input: {
    oidcSubject: string;
    email: string;
    name: string | null;
    role: string;
    groups: string[];
  }): Promise<UserRow>;
}

export interface CallbackSessionManager {
  createSession(
    userId: number,
    idToken: string,
    ipAddress: string | null,
    userAgent: string | null,
  ): Promise<string>;
}

export interface CallbackHandlerDeps {
  oidcClient: CallbackOidcClient;
  mapGroupsToRole: (groups: string[], mapping: RoleMappingConfig) => Role | null;
  userRepo: CallbackUserRepo;
  sessionManager: CallbackSessionManager;
  roleMapping: RoleMappingConfig;
  isSecure: boolean;
  /** Session TTL in hours, drives the cookie Max-Age so it matches the DB session lifetime. */
  sessionTtlHours: number;
}

export const CLEAR_STATE_COOKIE =
  'oidc_state=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0';

const stateCookieSchema = z.object({ state: z.string(), nonce: z.string(), codeVerifier: z.string().min(1) });

/** Throws when the sign-in fails, and only then: nobody gets a session unless this returns the redirect to the app. */
export async function handleCallback(
  deps: CallbackHandlerDeps,
  code: string,
  state: string,
  cookieHeader: string,
  ipAddress: string | null,
  userAgent: string | null,
): Promise<Response> {
  const stateMatch = /(?:^|;\s*)oidc_state=([^;]*)/.exec(cookieHeader);
  if (!stateMatch) {
    throw new SignInFailure('sign_in_expired', 'Missing state cookie');
  }

  let storedState: z.infer<typeof stateCookieSchema>;
  try {
    storedState = stateCookieSchema.parse(JSON.parse(decodeURIComponent(stateMatch[1])));
  } catch {
    throw new SignInFailure('sign_in_expired', 'Invalid state cookie');
  }

  if (state !== storedState.state) {
    throw new SignInFailure('sign_in_expired', 'State mismatch');
  }

  const tokens = await deps.oidcClient.exchangeCode(code, storedState.codeVerifier);

  // Providers vary on whether groups appear in userinfo or id_token; merge both.
  const userinfoGroups = await deps.oidcClient.getUserGroups(tokens.accessToken);

  // Signature verification (issuer, audience, alg pinned to the discovery document)
  // must happen before the nonce check, otherwise the nonce binds to a forgeable payload.
  const idTokenClaims = await deps.oidcClient.verifyIdToken(tokens.idToken);

  if (idTokenClaims.nonce !== storedState.nonce) {
    throw new SignInFailure('unexpected', 'Nonce mismatch');
  }

  const subject = idTokenClaims.sub;
  if (typeof subject !== 'string' || !subject) {
    throw new SignInFailure('unexpected', 'ID token missing required "sub" claim');
  }
  const email = idTokenClaims.email;
  if (typeof email !== 'string' || !email) {
    throw new SignInFailure('unexpected', 'ID token missing required "email" claim');
  }

  const idTokenGroups = groupsFromClaim('ID token', idTokenClaims.groups);
  const allGroups = [...new Set([...userinfoGroups, ...idTokenGroups])];

  const role = deps.mapGroupsToRole(allGroups, deps.roleMapping);

  if (!role) {
    const { admin, operator, viewer } = deps.roleMapping;
    console.warn(noMatchingGroupLog(allGroups, [admin, operator, viewer]));
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/denied',
        'Set-Cookie': CLEAR_STATE_COOKIE,
      },
    });
  }

  const name = typeof idTokenClaims.name === 'string' ? idTokenClaims.name : null;

  const user = await deps.userRepo.upsertFromOidc({
    oidcSubject: subject,
    email,
    name,
    role,
    groups: allGroups,
  });

  const rawSessionToken = await deps.sessionManager.createSession(
    user.id,
    tokens.idToken,
    ipAddress,
    userAgent,
  );

  const sessionCookie = buildSessionCookie(
    rawSessionToken,
    deps.isSecure,
    deps.sessionTtlHours * 3600,
  );

  return new Response(null, {
    status: 302,
    headers: [
      ['Location', '/'],
      ['Set-Cookie', sessionCookie],
      ['Set-Cookie', CLEAR_STATE_COOKIE],
    ],
  });
}

export async function callbackGetHandler({
  request,
}: {
  request: Request;
}): Promise<Response> {
  try {
    const { isAuthDisabled, loadAuthConfig } = await import('@/lib/config/auth-config');
    if (isAuthDisabled()) {
      return new Response(null, { status: 302, headers: { Location: '/' } });
    }

    const config = loadAuthConfig();
    const url = new URL(request.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');

    if (!code || !state) {
      const providerError = url.searchParams.get('error');
      throw new SignInFailure(
        'unexpected',
        providerError
          ? refusedByProviderLog(providerError, url.searchParams.get('error_description'), config.redirectUri)
          : 'Missing code or state',
      );
    }

    const { OidcClient } = await import('@/lib/auth/oidc-client');
    const { getOidcClientSecret } = await import('@/lib/auth/oidc-secrets');
    const { mapGroupsToRole } = await import('@/lib/auth/role-mapper');
    const { databaseConnectionManager } = await import('@/lib/clients/database-client');
    const { loadDatabaseConfig } = await import('@/lib/config/database-config');
    const { UserRepository } = await import('@/lib/database/repositories/user-repository');
    const { buildSessionManager } = await import('@/lib/auth/session-manager');

    const clientSecret = await getOidcClientSecret();

    const dbConfig = loadDatabaseConfig();
    const dbClient = await databaseConnectionManager.getClient(dbConfig);
    const userRepo = new UserRepository(dbClient.getPool());
    const sessionManager = await buildSessionManager();

    // Its deadline starts here, so a slow database is not reported as a provider that does not answer.
    const oidc = new OidcClient({
      issuerUrl: config.issuerUrl,
      clientId: config.clientId,
      clientSecret,
      redirectUri: config.redirectUri,
    });

    const cookieHeader = request.headers.get('cookie') ?? '';
    const ipAddress =
      request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
    const userAgent = request.headers.get('user-agent') ?? null;

    const isSecure = config.redirectUri.startsWith('https://');

    return await handleCallback(
      {
        oidcClient: oidc,
        mapGroupsToRole,
        userRepo,
        sessionManager,
        roleMapping: config.roleMapping,
        isSecure,
        sessionTtlHours: config.sessionTtlHours,
      },
      code,
      state,
      cookieHeader,
      ipAddress,
      userAgent,
    );
  } catch (err) {
    return signInFailedResponse('auth/callback', err);
  }
}
