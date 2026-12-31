import { createHash } from 'node:crypto';
import { buildClearSessionCookie, parseSessionCookie } from '@/lib/auth/session-cookie';

export interface LogoutHandlerDeps {
  /**
   * Returns the OIDC provider logout URL, or null if end_session_endpoint is absent.
   * Called only after the session is revoked, so a throw here cannot leave it alive.
   */
  getOidcLogoutUrl(idTokenHint?: string): Promise<string | null>;
  sessionManager: {
    /** Deletes the session and returns its id_token, or null if it has none that can be read. Rejects when the deletion fails. */
    signOut(hashedId: string): Promise<string | null>;
  };
  /** Called when signOut failed. The response removes the cookie either way, so the user cannot try again. */
  deleteSessionLater(hashedId: string): void;
  isSecure: boolean;
}

/**
 * Core logout logic: revokes the session, fetches the OIDC logout URL, and returns
 * the redirect response. Accepts explicit params so it can be tested without
 * relying on the Fetch API's cookie header (which Happy-DOM blocks as a forbidden header).
 *
 * @param deps - Injected dependencies
 * @param token - Raw session token from the cookie, or null if absent
 */
export async function handleLogout(
  deps: LogoutHandlerDeps,
  token: string | null,
): Promise<Response> {
  let oidcLogoutUrl: string | null = null;

  if (!token) {
    console.info('[auth/logout] Logout requested without an active session cookie');
  } else {
    const hashedId = createHash('sha256').update(token).digest('hex');
    try {
      const idToken = await deps.sessionManager.signOut(hashedId);

      try {
        oidcLogoutUrl = await deps.getOidcLogoutUrl(idToken ?? undefined);
      } catch (err) {
        console.error('[auth/logout] Failed to build OIDC logout URL:', err);
      }
    } catch (err) {
      console.error('[auth/logout] Could not delete the session, trying again until it is deleted:', err);
      deps.deleteSessionLater(hashedId);
    }
  }

  // prompt=login forces re-auth when the provider still holds a valid browser session.
  const redirectTo = oidcLogoutUrl ?? '/login?prompt=login';

  return new Response(null, {
    status: 302,
    headers: {
      Location: redirectTo,
      'Set-Cookie': buildClearSessionCookie(deps.isSecure),
    },
  });
}

export async function logoutWithCookie(cookieHeader: string): Promise<Response> {
  const { isAuthDisabled, isSecureCookie, loadAuthConfig } = await import(
    '@/lib/config/auth-config'
  );

  if (isAuthDisabled()) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/login?prompt=login',
        'Set-Cookie': buildClearSessionCookie(isSecureCookie()),
      },
    });
  }

  const config = loadAuthConfig();
  const isSecure = config.redirectUri.startsWith('https://');

  const token = parseSessionCookie(cookieHeader, isSecure);

  // Build session manager lazily: only connect to the DB when there's an active session to revoke.
  const sessionManager = {
    signOut: async (hashedId: string) => {
      const { buildSessionManager } = await import('@/lib/auth/session-manager');
      return (await buildSessionManager()).signOut(hashedId);
    },
  };

  const { pendingSignOuts } = await import('@/lib/auth/pending-sign-outs');
  const deleteSessionLater = (hashedId: string) => pendingSignOuts.add(hashedId);

  const getOidcLogoutUrl = async (idTokenHint?: string): Promise<string | null> => {
    const { OidcClient } = await import('@/lib/auth/oidc-client');
    const { getOidcClientSecret } = await import('@/lib/auth/oidc-secrets');
    const clientSecret = await getOidcClientSecret();
    const oidc = new OidcClient({
      issuerUrl: config.issuerUrl,
      clientId: config.clientId,
      clientSecret,
      redirectUri: config.redirectUri,
    });
    return oidc.getLogoutUrl(`${new URL(config.redirectUri).origin}/login`, idTokenHint);
  };

  return handleLogout({ getOidcLogoutUrl, sessionManager, deleteSessionLater, isSecure }, token);
}

export async function logoutGetHandler({ request }: { request: Request }): Promise<Response> {
  return logoutWithCookie(request.headers.get('cookie') ?? '');
}
