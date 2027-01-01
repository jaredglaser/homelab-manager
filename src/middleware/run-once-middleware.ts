import { createMiddleware } from '@tanstack/react-start';

export const ACTION_ID_HEADER = 'x-action-id';

// Not crypto.randomUUID: browsers leave it out on plain http pages, except on localhost.
function newActionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Registered for every server function in `src/start.ts`.
 *
 * When the connection drops before the answer arrives, Chromium sends the same POST again on a new connection, and the page never knows.
 * The app would then run the action twice, for example two deploys for one press.
 * So the page gives each call its own id, and the server runs each id once.
 */
export const runOnceMiddleware = createMiddleware({ type: 'function' })
  .client(({ method, next }) =>
    next(method === 'POST' ? { headers: { [ACTION_ID_HEADER]: newActionId() } } : {}),
  )
  .server(async ({ next, serverFnMeta }) => {
    const { getRequest } = await import('@tanstack/start-server-core');
    const request = getRequest();
    const actionId = request.headers.get(ACTION_ID_HEADER);
    // A page that was open while the app was updated sends no id.
    if (request.method !== 'POST' || !actionId) return await next();

    const { runOnce } = await import('@/lib/run-once');
    return await runOnce({ request, functionId: serverFnMeta.id, actionId }, () => next());
  });
