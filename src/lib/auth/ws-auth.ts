import type { AuthenticatedSession } from '@/lib/auth/types';

/**
 * Callers turn a null result into a 401 Response themselves. The session is checked only here, when the WebSocket
 * opens. Without `sessionWatch.watch()` on the returned session, the WebSocket stays open after the user signs out.
 */
export async function authenticateWsUpgrade(request: Request): Promise<AuthenticatedSession | null> {
  const { resolveSessionFromCookie } = await import('@/lib/auth/resolve-user');
  return resolveSessionFromCookie(request);
}
