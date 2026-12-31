import type { AuthenticatedSession } from '@/lib/auth/types';

/**
 * Callers turn a null result into a 401 Response themselves. This checks the session once, when the WebSocket opens.
 * Callers must also pass the returned session to `sessionWatch.watch()`, or the WebSocket stays open after sign-out.
 */
export async function authenticateWsUpgrade(request: Request): Promise<AuthenticatedSession | null> {
  const { resolveSessionFromCookie } = await import('@/lib/auth/resolve-user');
  return resolveSessionFromCookie(request);
}
