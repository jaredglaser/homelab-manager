import { createMiddleware } from '@tanstack/react-start';
import { ACTION_ID_HEADER } from '@/middleware/action-id-middleware';
import { authMiddleware } from '@/middleware/auth-middleware';
import { requireRole } from '@/lib/auth/require-role';
import type { Role } from '@/lib/auth/types';

async function runActionOnce<Answer extends object>(functionId: string, run: () => Promise<Answer>): Promise<Answer> {
  const { getRequest } = await import('@tanstack/start-server-core');
  const request = getRequest();
  const actionId = request.headers.get(ACTION_ID_HEADER);
  // A page that was open while the app was updated sends no id.
  if (!actionId) return await run();

  const { runOnce } = await import('@/lib/run-once');
  return await runOnce({ request, functionId, actionId }, run);
}

export function roleMiddleware(...allowed: [Role, ...Role[]]) {
  return createMiddleware({ type: 'function' })
    .middleware([authMiddleware])
    .server(({ next, context, method, serverFnMeta }) => {
      requireRole(...allowed)(context.user);
      return method === 'POST' ? runActionOnce(serverFnMeta.id, () => next()) : next();
    });
}
