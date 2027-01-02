import '@tanstack/react-start/server-only';
import { createHash } from 'node:crypto';
import { parseSessionCookie } from '@/lib/auth/session-cookie';
import { isSecureCookie } from '@/lib/config/auth-config';

export const KEEP_ANSWER_MS = 60_000;

// In memory only: an answer can hold a secret that is shown once, such as a new git token.
const answers = new Map<string, Promise<{ result: unknown; sendContext: unknown }>>();

/** The result of a middleware's `next()` also holds the input of the request, such as a pasted password. That part is not kept. */
function partForTheBrowser(answer: object): { result: unknown; sendContext: unknown } {
  return {
    result: 'result' in answer ? answer.result : undefined,
    sendContext: 'sendContext' in answer ? answer.sendContext : undefined,
  };
}

/**
 * Runs an action, unless the same session already sent this action with the same id.
 * Then it returns the answer of that first request, and waits for it if the action is still running.
 *
 * Call it only after the sign-in and role checks. Before them, anyone could fill the memory with requests.
 */
export async function runOnce<Answer extends object>(
  { request, functionId, actionId }: { request: Request; functionId: string; actionId: string },
  run: () => Promise<Answer>,
): Promise<Answer> {
  const sessionToken = parseSessionCookie(request.headers.get('cookie'), isSecureCookie());
  const key = createHash('sha256').update(JSON.stringify([sessionToken, functionId, actionId])).digest('hex');

  const firstAnswer = answers.get(key);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the key names the function, so the kept answer is one of its own.
  if (firstAnswer) return (await firstAnswer) as Answer;

  const running = run();
  const answer = running.then(partForTheBrowser);
  answers.set(key, answer);
  const dropInAMinute = () => {
    setTimeout(() => answers.delete(key), KEEP_ANSWER_MS).unref();
  };
  answer.then(dropInAMinute, dropInAMinute);
  return await running;
}
