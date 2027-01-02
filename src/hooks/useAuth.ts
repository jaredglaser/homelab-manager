import { useEffect } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useQuery, type Query } from '@tanstack/react-query';
import { getSession } from '@/data/auth.functions';
import { queryClient } from '@/lib/query-client';
import { isDatabaseAwayError } from '@/lib/errors/tagged-server-error';
import { SYNTHETIC_ADMIN } from '@/lib/auth/types';
import type { AuthUser } from '@/lib/auth/types';

export const SESSION_QUERY_KEY = ['auth', 'session'] as const;

export type SessionState =
  | { status: 'loading' }
  | { status: 'signed-in'; user: AuthUser }
  | { status: 'auth-disabled' }
  | { status: 'signed-out' }
  /** Nobody can tell yet who is signed in. The check goes on until the database is back. */
  | { status: 'database-away' }
  | { status: 'failed' };

async function fetchSession(): Promise<AuthUser | null> {
  try {
    return await getSession();
  } catch (error) {
    console.error('[useAuth] Session check failed:', error);
    throw error;
  }
}

// Long enough that the components a page mounts together, and the page AppShell reveals once the first check lands, share one request.
const SESSION_STALE_MS = 5_000;

const AWAIT_SIGN_IN_POLL_MS = 2_000;

/**
 * The session from the app's shared query. `page` consumers refetch it when they mount and when the
 * window regains focus, so an expired session or a changed role shows up at either moment. An
 * `awaitSignIn` consumer refetches it every 2 seconds while this tab is visible, to notice a sign-in
 * finished in another window. That window can't be relied on to report back, because a sign-in
 * provider's Cross-Origin-Opener-Policy header cuts the link between the two windows. A consumer
 * with neither option, such as a role-gated button, only reads the session.
 */
export function useSession({ page = false, awaitSignIn = false }: { page?: boolean; awaitSignIn?: boolean } = {}): SessionState {
  const { data, isPending, isLoadingError, failureReason } = useQuery(
    {
      queryKey: SESSION_QUERY_KEY,
      queryFn: fetchSession,
      staleTime: SESSION_STALE_MS,
      gcTime: Infinity,
      retry: (_failures, err) => isDatabaseAwayError(err),
      refetchOnMount: page,
      // While signed out, every return to this tab checks the session again, even within SESSION_STALE_MS. The user may have just signed in again in another tab.
      refetchOnWindowFocus: page && (({ state }: Query<AuthUser | null>) => (state.data === null ? 'always' : true)),
      refetchInterval: awaitSignIn && AWAIT_SIGN_IN_POLL_MS,
      refetchOnReconnect: false,
    },
    queryClient,
  );
  if (isPending) return { status: isDatabaseAwayError(failureReason) ? 'database-away' : 'loading' };
  // A refetch that fails keeps the last session: a restarting server or a network not yet up after sleep is not a logout.
  if (isLoadingError) return { status: 'failed' };
  if (!data) return { status: 'signed-out' };
  if (data.id === SYNTHETIC_ADMIN.id) return { status: 'auth-disabled' };
  return { status: 'signed-in', user: data };
}

function usePageSession(): { session: SessionState; mustLogIn: boolean } {
  const session = useSession({ page: true });
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const mustLogIn = session.status === 'signed-out' || session.status === 'failed';

  // Runs again when the address changes, because a click on a link while /login still loads cancels the way there.
  useEffect(() => {
    if (mustLogIn && pathname !== '/login') void navigate({ to: '/login' });
  }, [mustLogIn, pathname, navigate]);

  return { session, mustLogIn };
}

/**
 * Reads the shared session, refetching it on mount, and redirects to /login when there is none or the check failed.
 *
 * @returns user - the authenticated user, or null when auth is disabled or not logged in
 * @returns loading - true until the session check resolves
 * @returns mustLogIn - true when the user is being sent to /login
 */
export function useAuth(): { user: AuthUser | null; loading: boolean; mustLogIn: boolean } {
  const { session, mustLogIn } = usePageSession();
  return {
    user: session.status === 'signed-in' ? session.user : null,
    loading: session.status === 'loading',
    mustLogIn,
  };
}

export type RoleRequirement = 'write' | 'admin';

export const VIEWER_DENIED_COPY = 'Your role can view but not change things. Ask an operator or admin.';
export const OPERATOR_DENIED_COPY = 'Only an admin can do this.';

export type RoleAccess =
  | { kind: 'allowed' }
  | { kind: 'unknown' }
  | { kind: 'denied'; reason: string };

/** `write` is admin or operator. A session still loading, or one whose check failed, is unknown and never allowed. */
export function roleAccess(session: SessionState, requires: RoleRequirement): RoleAccess {
  if (session.status === 'auth-disabled') return { kind: 'allowed' };
  if (session.status !== 'signed-in') return { kind: 'unknown' };
  const { role } = session.user;
  if (role === 'admin') return { kind: 'allowed' };
  if (role === 'operator' && requires === 'write') return { kind: 'allowed' };
  return { kind: 'denied', reason: role === 'operator' ? OPERATOR_DENIED_COPY : VIEWER_DENIED_COPY };
}

export function useRoleAccess(requires: RoleRequirement): RoleAccess {
  return roleAccess(useSession(), requires);
}

/** True when the session may call server functions guarded by `roleMiddleware('admin', 'operator')`. Refetches and redirects like `useAuth`. */
export function useCanWrite(): boolean {
  return roleAccess(usePageSession().session, 'write').kind === 'allowed';
}
