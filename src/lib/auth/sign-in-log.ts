import { SignInFailure } from '@/lib/auth/sign-in-failure';

// RFC 6749 sections 4.1.2.1 and 5.2, OpenID Connect Core section 3.1.2.6.
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  'access_denied',
  'account_selection_required',
  'consent_required',
  'interaction_required',
  'invalid_client',
  'invalid_grant',
  'invalid_request',
  'invalid_request_object',
  'invalid_request_uri',
  'invalid_scope',
  'login_required',
  'registration_not_supported',
  'request_not_supported',
  'request_uri_not_supported',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_grant_type',
  'unsupported_response_type',
]);

/** The only part of a provider's error that may be logged: its other text can quote a secret, an address or the sign-in's own code. */
export function loggedOAuthError(error: string): string {
  return OAUTH_ERROR_CODES.has(error) ? error : 'an error code that is not in the standard';
}

// How Pocket ID 3 words its refusal of a callback address with http://. The error code it sends with it is the general invalid_request.
const HTTP_ADDRESS_REFUSED = /insecure protocol, http is only allowed/i;

/**
 * Names the cause when it is a known one. The provider's text is only compared, never quoted, because it can hold a secret.
 * Anyone can open a callback link with a text of their own, so the configured address must fit the cause too.
 */
export function refusedByProviderLog(error: string, description: string | null, redirectUri: string): string {
  const code = loggedOAuthError(error);
  if (redirectUri.startsWith('http://') && description !== null && HTTP_ADDRESS_REFUSED.test(description)) {
    return `The sign-in provider does not accept a callback address that starts with http:// (${code}). Serve the app over https://, then use that address in OIDC_REDIRECT_URI and as the callback URL at the provider. See "Callback URL with http://" in the self-hosting guide.`;
  }
  if (code === 'access_denied') {
    return `The sign-in was cancelled at the provider, or the provider does not allow this user (${code}).`;
  }
  return `The sign-in provider refused the sign-in: ${code}. The provider's own log may say why.`;
}

export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

// Messages of libraries can quote settings, and jose's error for a refused ID token holds all its claims.
// A plain Error without a code comes from our own checks, such as a missing setting.
function unexpectedErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return 'something other than an error was thrown';
  const code = errorCode(err);
  const claim = (err as { claim?: unknown }).claim;
  const facts = [code, typeof claim === 'string' && `claim ${claim}`].filter(Boolean).join(', ');
  const summary = err.constructor === Error && code === undefined ? `Error: ${err.message}` : `${err.name}${facts && ` (${facts})`}`;
  const frames = (err.stack ?? '').replace(err.message, '').split('\n').filter((line) => /^\s+at .+:\d+:\d+\)?$/.test(line));
  return [summary, ...frames].join('\n');
}

/** Logs the cause and sends the browser back to the sign-in page, which shows the text for the reason. */
export function signInFailedResponse(source: string, err: unknown): Response {
  const known = err instanceof SignInFailure;
  console.error(`[${source}] Sign-in failed: ${known ? err.message : unexpectedErrorDetail(err)}`);
  return new Response(null, {
    status: 302,
    headers: { Location: `/login?error=${known ? err.reason : 'unexpected'}` },
  });
}

const INVISIBLE = String.raw`\p{C}\p{Zl}\p{Zp}`;
const MAX_LOGGED_GROUPS = 20;
const MAX_LOGGED_GROUP_LENGTH = 100;
const PLAIN_GROUP = new RegExp(`^(?! )(?:(?![",])[^${INVISIBLE}\\p{Z}]| (?!$))+$`, 'u');

// A name that only looks like an expected one, through a space or an invisible character, is quoted with that character spelled out.
function loggedGroup(group: string): string {
  const short = group.length > MAX_LOGGED_GROUP_LENGTH ? `${group.slice(0, MAX_LOGGED_GROUP_LENGTH)}...` : group;
  if (PLAIN_GROUP.test(short)) return short;
  const spelledOut = short.replace(
    new RegExp(`(?! )[${INVISIBLE}\\p{Z}]`, 'gu'),
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
  return `"${spelledOut}"`;
}

export function noMatchingGroupLog(received: string[], expected: string[]): string {
  const names = received.slice(0, MAX_LOGGED_GROUPS).map(loggedGroup);
  const rest = received.length - names.length;
  const list = names.length === 0 ? 'no groups' : names.join(', ') + (rest > 0 ? ` and ${rest} more` : '');
  return `Sign-in refused: no matching group. Received: ${list}. Expected one of: ${expected.join(', ')}.`;
}

/** The group names in a claim. Anything but a list gives no access, and the log says so, because the list then looks empty. */
export function groupsFromClaim(source: 'userinfo' | 'ID token', claim: unknown): string[] {
  if (Array.isArray(claim)) return claim.filter((group): group is string => typeof group === 'string');
  if (claim !== undefined && claim !== null) {
    console.warn(`[auth/callback] The groups claim in the ${source} is not a list, so it was ignored.`);
  }
  return [];
}
