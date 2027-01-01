import '@tanstack/react-start/server-only';
import { createHash } from 'node:crypto';
import { resolveUserFromCookie } from '@/lib/auth/resolve-user';
import { parseSessionCookie } from '@/lib/auth/session-cookie';
import { isSecureCookie } from '@/lib/config/auth-config';
import { AuthError } from '@/middleware/auth-middleware';

export const KEEP_ANSWER_MS = 60_000;

// In memory only: an answer can hold a secret that is shown once, such as a new git token.
const answers = new Map<string, Promise<unknown>>();

/**
 * Runs an action, unless the same session already sent this action with the same id.
 * Then it returns the answer of that first request, and waits for it if the action is still running.
 */
export async function runOnce<Answer>(
  { request, functionId, actionId }: { request: Request; functionId: string; actionId: string },
  run: () => Promise<Answer>,
): Promise<Answer> {
  const sessionToken = parseSessionCookie(request.headers.get('cookie'), isSecureCookie());
  const key = createHash('sha256').update(JSON.stringify([sessionToken, functionId, actionId])).digest('hex');

  const firstAnswer = answers.get(key);
  if (firstAnswer) {
    // The session can end between the two requests. Running the action then gets the usual refusal.
    if (!(await resolveUserFromCookie(request))) return await run();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the key names the function, so the kept answer is one of its own.
    return (await firstAnswer) as Answer;
  }

  const answer = run();
  answers.set(key, answer);
  const dropInAMinute = () => {
    setTimeout(() => answers.delete(key), KEEP_ANSWER_MS).unref();
  };
  answer.then(dropInAMinute, (error: unknown) => {
    // Anyone can send requests without a session, so keeping their refusals would let them fill the memory.
    if (error instanceof AuthError) answers.delete(key);
    else dropInAMinute();
  });
  return await answer;
}
