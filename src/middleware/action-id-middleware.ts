import { createMiddleware } from '@tanstack/react-start';

export const ACTION_ID_HEADER = 'x-action-id';

// Not crypto.randomUUID: browsers leave it out on plain http pages, except on localhost.
function newActionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Registered for every server function in `src/start.ts`.
 *
 * When the connection drops before the answer arrives, Chromium and Firefox send the same POST again on a new connection, and the page never knows.
 * The app would then run the action twice, for example two deploys for one press.
 * So the page gives each call its own id, and `roleMiddleware` on the server runs each id once.
 */
export const actionIdMiddleware = createMiddleware({ type: 'function' }).client(({ method, next }) =>
  next(method === 'POST' ? { headers: { [ACTION_ID_HEADER]: newActionId() } } : {}),
);
