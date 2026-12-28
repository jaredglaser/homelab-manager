import { SignInFailure } from '@/lib/auth/sign-in-failure';
import { serverEnv } from '@/lib/config/env';

const INVISIBLE = String.raw`\p{C}\p{Zl}\p{Zp}`;
const MAX_LOGGED_TEXT_LENGTH = 300;

/** A value the log must not hold, and what stands in its place. */
export type HiddenValue = [value: string | undefined, label: string];

function settingValues(): HiddenValue[] {
  const issuerUrl = serverEnv.OIDC_ISSUER_URL;
  return [
    [serverEnv.OIDC_CLIENT_SECRET, 'OIDC_CLIENT_SECRET'],
    [serverEnv.OIDC_CLIENT_ID, 'OIDC_CLIENT_ID'],
    [serverEnv.OIDC_REDIRECT_URI, 'OIDC_REDIRECT_URI'],
    [issuerUrl, 'OIDC_ISSUER_URL'],
    [issuerUrl && URL.parse(issuerUrl)?.hostname, 'OIDC_ISSUER_URL'],
    [serverEnv.POSTGRES_PASSWORD, 'POSTGRES_*'],
    [serverEnv.POSTGRES_USER, 'POSTGRES_*'],
    [serverEnv.POSTGRES_DB, 'POSTGRES_*'],
    [serverEnv.POSTGRES_HOST, 'POSTGRES_*'],
  ];
}

function withoutHiddenValues(text: string, hidden: HiddenValue[]): string {
  const labels = new Map<string, string>();
  for (const [value, label] of hidden) {
    const trimmed = value?.trim();
    if (!trimmed) continue;
    const formEncoded = new URLSearchParams({ v: trimmed }).toString().slice(2);
    for (const form of [trimmed, encodeURIComponent(trimmed), formEncoded]) labels.set(form.toLowerCase(), label);
  }
  if (labels.size === 0) return text;
  // Longest first, so that a client ID inside the redirect URI does not leave the rest of that address behind.
  const forms = [...labels.keys()].sort((a, b) => b.length - a.length);
  const pattern = forms.map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, String.raw`\$&`)).join('|');
  return text.replace(new RegExp(pattern, 'gi'), (match) => `[${labels.get(match.toLowerCase()) ?? 'hidden'}]`);
}

/** Text from outside for one log line: without setting values, the given secrets and e-mail addresses. */
export function forLog(text: string, secrets: HiddenValue[] = []): string {
  const flat = withoutHiddenValues(text, [...secrets, ...settingValues()])
    .replace(/[^\s@<>"'(),;:]+(?:@|%40)[^\s@<>"'(),;:]+/gi, '[e-mail address]')
    .replace(new RegExp(`[${INVISIBLE}]+`, 'gu'), ' ')
    .trim();
  return flat.length > MAX_LOGGED_TEXT_LENGTH ? `${flat.slice(0, MAX_LOGGED_TEXT_LENGTH)}...` : flat;
}

function unexpectedErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return forLog(String(err));
  // Never the error object itself: a rejected ID token's error carries all its claims, the e-mail address among them.
  const { code } = err as { code?: unknown };
  // The stack repeats the message with everything it quotes, so only the part after it is logged.
  const [, ...afterMessage] = err.message ? (err.stack ?? '').split(err.message) : [];
  return `${err.name}${typeof code === 'string' ? ` (${code})` : ''}: ${forLog(err.message)}${afterMessage.join('')}`;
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
