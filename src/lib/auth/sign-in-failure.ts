export const SIGN_IN_FAILURE_REASONS = [
  'provider_unreachable',
  'certificate_untrusted',
  'client_refused',
  'sign_in_expired',
  'unexpected',
] as const;
export type SignInFailureReason = (typeof SIGN_IN_FAILURE_REASONS)[number];

/** A failed sign-in whose cause is known. The reason picks the text on the sign-in page, the message only reaches the log. */
export class SignInFailure extends Error {
  constructor(
    readonly reason: SignInFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SignInFailure';
  }
}

/** Logs the cause and sends the browser back to the sign-in page, which shows the text for the reason. */
export function signInFailedResponse(source: string, err: unknown): Response {
  const known = err instanceof SignInFailure;
  // Never the error object itself: a rejected ID token's error carries all its claims, the e-mail address among them.
  const detail = known ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(`[${source}] Sign-in failed: ${detail}`);
  return new Response(null, {
    status: 302,
    headers: { Location: `/login?error=${known ? err.reason : 'unexpected'}` },
  });
}

/** Provider text for one log line: without control, invisible and line-separating characters, and cut to a length. */
export function cleanForLog(text: string, maxLength: number): string {
  const flat = text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength)}...` : flat;
}

const MAX_LOGGED_GROUPS = 20;
const MAX_LOGGED_GROUP_LENGTH = 100;

export function noMatchingGroupLog(received: string[], expected: string[]): string {
  const names = received.slice(0, MAX_LOGGED_GROUPS).map((group) => cleanForLog(group, MAX_LOGGED_GROUP_LENGTH));
  const rest = received.length - names.length;
  const list = names.length === 0 ? 'no groups' : names.join(', ') + (rest > 0 ? ` and ${rest} more` : '');
  return `Sign-in refused: no matching group. Received: ${list}. Expected one of: ${expected.join(', ')}.`;
}
