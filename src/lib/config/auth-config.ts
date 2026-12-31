import type { AuthConfig } from '@/lib/auth/types';
import { serverEnv } from '@/lib/config/env';
import { SETTING_PROBLEM_COPY } from '@/lib/errors/setting-problem-copy';

const TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSY_VALUES = new Set(['false', '0', 'no', 'off']);

function normalizedAuthDisabled(): string | undefined {
  return serverEnv.AUTH_DISABLED?.trim().toLowerCase();
}

/**
 * Authentication is required by default; disabling it is an explicit opt-out.
 * Returns true only when AUTH_DISABLED is set to a truthy value (true/1/yes/on,
 * case-insensitive). Unset, empty, falsy, or mistyped values keep auth on, so
 * a typo fails closed instead of silently serving every request as a
 * synthetic admin. signInSettingProblems() reports unrecognized values.
 */
export function isAuthDisabled(): boolean {
  const value = normalizedAuthDisabled();
  return value !== undefined && TRUTHY_VALUES.has(value);
}

/** One text for each sign-in setting that cannot work. With sign-in turned off, the others are not checked. */
export function signInSettingProblems(): string[] {
  const value = normalizedAuthDisabled();
  if (value && !TRUTHY_VALUES.has(value) && !FALSY_VALUES.has(value)) return [SETTING_PROBLEM_COPY.unknownAuthDisabled];
  if (isAuthDisabled()) return [];

  const problems: string[] = [];
  const missing = (['OIDC_ISSUER_URL', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI'] as const).filter((name) => !serverEnv[name]?.trim());
  if (missing.length > 0) problems.push(SETTING_PROBLEM_COPY.missingSignInSettings(missing));

  for (const name of ['OIDC_ISSUER_URL', 'OIDC_REDIRECT_URI'] as const) {
    const address = serverEnv[name];
    if (address && !/^\s*https?:/i.test(address)) problems.push(SETTING_PROBLEM_COPY.addressWithoutHttp(name));
  }

  if (!hasValidSessionTtl()) problems.push(SETTING_PROBLEM_COPY.invalidSessionTtl);
  for (const name of ['OIDC_ROLE_ADMIN', 'OIDC_ROLE_OPERATOR', 'OIDC_ROLE_VIEWER'] as const) {
    if (!serverEnv[name]) problems.push(SETTING_PROBLEM_COPY.emptyRoleGroup(name));
  }
  return problems;
}

function hasValidSessionTtl(): boolean {
  try {
    return serverEnv.SESSION_TTL_HOURS > 0;
  } catch {
    return false;
  }
}

/** Called from initServer(). Checks only AUTH_ENABLED, because the server answers no request while another sign-in setting is wrong. */
export function enforceAuthConfig(): void {
  if (serverEnv.AUTH_ENABLED !== undefined) {
    throw new Error(
      'AUTH_ENABLED was replaced by AUTH_DISABLED; authentication is now required by default. ' +
        'Remove AUTH_ENABLED, then either configure OIDC (OIDC_ISSUER_URL, OIDC_CLIENT_ID, ' +
        'OIDC_REDIRECT_URI) or set AUTH_DISABLED=true to run without login on a trusted network.'
    );
  }

  if (isAuthDisabled()) {
    console.warn(
      '[Auth] AUTHENTICATION IS DISABLED (AUTH_DISABLED=true). Every request runs as a ' +
        'synthetic admin. Keep the dashboard on a trusted network.'
    );
  }
}

/**
 * Picks the session cookie name on read paths that hold no parsed AuthConfig.
 * Unlike loadAuthConfig(), this must never throw on incomplete OIDC env vars:
 * an unauthenticated request has to resolve to null, not a 500.
 */
export function isSecureCookie(): boolean {
  return serverEnv.OIDC_REDIRECT_URI?.startsWith('https://') ?? false;
}

/** The dashboard's public origin, taken from OIDC_REDIRECT_URI. Null when it is unset or not an http(s) URL, so a bad value never widens a check. */
export function oidcRedirectOrigin(): string | null {
  const url = URL.parse(serverEnv.OIDC_REDIRECT_URI ?? '');
  return url?.protocol === 'http:' || url?.protocol === 'https:' ? url.origin : null;
}

export function loadAuthConfig(): AuthConfig {
  const issuerUrl = serverEnv.OIDC_ISSUER_URL;
  const clientId = serverEnv.OIDC_CLIENT_ID;
  const redirectUri = serverEnv.OIDC_REDIRECT_URI;

  if (!issuerUrl || !clientId || !redirectUri) {
    throw new Error(
      'OIDC configuration incomplete. Required: OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_REDIRECT_URI'
    );
  }

  const sessionTtlHours = serverEnv.SESSION_TTL_HOURS;

  const roleMapping = {
    admin: serverEnv.OIDC_ROLE_ADMIN,
    operator: serverEnv.OIDC_ROLE_OPERATOR,
    viewer: serverEnv.OIDC_ROLE_VIEWER,
  };
  if (!roleMapping.admin || !roleMapping.operator || !roleMapping.viewer) {
    throw new Error('OIDC_ROLE_ADMIN, OIDC_ROLE_OPERATOR, and OIDC_ROLE_VIEWER must be non-empty');
  }

  return {
    issuerUrl,
    clientId,
    redirectUri,
    sessionTtlHours,
    roleMapping,
  };
}
