import { describe, it, expect, afterEach, beforeEach, spyOn } from 'bun:test';
import { loadAuthConfig, isAuthDisabled, enforceAuthConfig, signInSettingProblems } from '@/lib/config/auth-config';
import { SETTING_PROBLEM_COPY } from '@/lib/errors/setting-problem-copy';

describe('loadAuthConfig', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('throws when OIDC_ISSUER_URL is missing', () => {
    delete process.env.OIDC_ISSUER_URL;
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';

    expect(() => loadAuthConfig()).toThrow(
      'OIDC configuration incomplete. Required: OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_REDIRECT_URI'
    );
  });

  it('throws when OIDC_CLIENT_ID is missing', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    delete process.env.OIDC_CLIENT_ID;
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';

    expect(() => loadAuthConfig()).toThrow(
      'OIDC configuration incomplete. Required: OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_REDIRECT_URI'
    );
  });

  it('throws when OIDC_REDIRECT_URI is missing', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    delete process.env.OIDC_REDIRECT_URI;

    expect(() => loadAuthConfig()).toThrow(
      'OIDC configuration incomplete. Required: OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_REDIRECT_URI'
    );
  });

  it('returns correct config with all vars set', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    process.env.SESSION_TTL_HOURS = '12';
    process.env.OIDC_ROLE_ADMIN = 'my-admins';
    process.env.OIDC_ROLE_OPERATOR = 'my-operators';
    process.env.OIDC_ROLE_VIEWER = 'my-viewers';

    const config = loadAuthConfig();
    expect(config.issuerUrl).toBe('https://pocketid.example.com');
    expect(config.clientId).toBe('homelab-manager');
    expect(config.redirectUri).toBe('http://localhost:3000/api/auth/callback');
    expect(config.sessionTtlHours).toBe(12);
    expect(config.roleMapping.admin).toBe('my-admins');
    expect(config.roleMapping.operator).toBe('my-operators');
    expect(config.roleMapping.viewer).toBe('my-viewers');
  });

  it('throws when SESSION_TTL_HOURS is not a positive integer string', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    process.env.SESSION_TTL_HOURS = 'abc';

    expect(() => loadAuthConfig()).toThrow('SESSION_TTL_HOURS must be a positive integer');
  });

  it('throws when SESSION_TTL_HOURS is zero', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    process.env.SESSION_TTL_HOURS = '0';

    expect(() => loadAuthConfig()).toThrow('SESSION_TTL_HOURS must be a positive integer');
  });

  it('throws when OIDC_ROLE_ADMIN is set to whitespace only', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    process.env.OIDC_ROLE_ADMIN = '   ';

    expect(() => loadAuthConfig()).toThrow(
      'OIDC_ROLE_ADMIN, OIDC_ROLE_OPERATOR, and OIDC_ROLE_VIEWER must be non-empty'
    );
  });

  it('defaults SESSION_TTL_HOURS to 8 when not set', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    delete process.env.SESSION_TTL_HOURS;

    const config = loadAuthConfig();
    expect(config.sessionTtlHours).toBe(8);
  });

  it('defaults role mapping group names when not set', () => {
    process.env.OIDC_ISSUER_URL = 'https://pocketid.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_REDIRECT_URI = 'http://localhost:3000/api/auth/callback';
    delete process.env.OIDC_ROLE_ADMIN;
    delete process.env.OIDC_ROLE_OPERATOR;
    delete process.env.OIDC_ROLE_VIEWER;

    const config = loadAuthConfig();
    expect(config.roleMapping.admin).toBe('homelab-admins');
    expect(config.roleMapping.operator).toBe('homelab-operators');
    expect(config.roleMapping.viewer).toBe('homelab-viewers');
  });
});

describe('isAuthDisabled', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('returns false when AUTH_DISABLED is not set (auth required by default)', () => {
    delete process.env.AUTH_DISABLED;
    expect(isAuthDisabled()).toBe(false);
  });

  it.each(['true', '1', 'YES', ' on '])(
    'returns true for truthy value %p (case-insensitive, trimmed)',
    (value) => {
      process.env.AUTH_DISABLED = value;
      expect(isAuthDisabled()).toBe(true);
    },
  );

  it.each(['false', '0', 'no', 'off', ''])('returns false for falsy value %p', (value) => {
    process.env.AUTH_DISABLED = value;
    expect(isAuthDisabled()).toBe(false);
  });

  it('returns false for an unrecognized value (fails closed)', () => {
    process.env.AUTH_DISABLED = 'definitely';
    expect(isAuthDisabled()).toBe(false);
  });
});

describe('enforceAuthConfig', () => {
  const originalEnv = { ...process.env };
  let warnSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.AUTH_ENABLED;
    delete process.env.AUTH_DISABLED;
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.OIDC_CLIENT_ID;
    delete process.env.OIDC_REDIRECT_URI;
  });

  afterEach(() => {
    warnSpy.mockRestore();
    process.env = { ...originalEnv };
  });

  it('throws when the removed AUTH_ENABLED variable is set (any value)', () => {
    process.env.AUTH_ENABLED = 'false';
    expect(() => enforceAuthConfig()).toThrow(/AUTH_ENABLED was replaced by AUTH_DISABLED/);
  });

  it('warns without throwing when auth is disabled', () => {
    process.env.AUTH_DISABLED = 'true';
    expect(() => enforceAuthConfig()).not.toThrow();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain('AUTHENTICATION IS DISABLED');
  });

  it('does not warn when auth is required', () => {
    expect(() => enforceAuthConfig()).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('signInSettingProblems', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    for (const name of Object.keys(process.env)) {
      if (/^(AUTH_|OIDC_|SESSION_)/.test(name)) delete process.env[name];
    }
    process.env.OIDC_ISSUER_URL = 'https://id.example.com';
    process.env.OIDC_CLIENT_ID = 'homelab-manager';
    process.env.OIDC_CLIENT_SECRET = 'client-secret';
    process.env.OIDC_REDIRECT_URI = 'http://192.168.1.10:3000/api/auth/callback';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('finds none when sign-in is set up', () => {
    expect(signInSettingProblems()).toEqual([]);
  });

  it('names only the settings that are missing, an empty one included', () => {
    process.env.OIDC_CLIENT_ID = '';
    delete process.env.OIDC_REDIRECT_URI;
    expect(signInSettingProblems()).toEqual([SETTING_PROBLEM_COPY.missingSignInSettings(['OIDC_CLIENT_ID', 'OIDC_REDIRECT_URI'])]);
  });

  it.each([undefined, '', ' '])('names the client secret when it is %p, because every sign-in needs one', (secret) => {
    delete process.env.OIDC_CLIENT_SECRET;
    if (secret !== undefined) process.env.OIDC_CLIENT_SECRET = secret;
    expect(signInSettingProblems()).toEqual([SETTING_PROBLEM_COPY.missingSignInSettings(['OIDC_CLIENT_SECRET'])]);
  });

  it.each(['OIDC_ISSUER_URL', 'OIDC_REDIRECT_URI'])('names %s when it has no http:// or https://', (name) => {
    process.env[name] = 'id.example.com:8443/callback';
    expect(signInSettingProblems()).toEqual([SETTING_PROBLEM_COPY.addressWithoutHttp(name)]);
  });

  it.each(['HTTPS://id.example.com', ' https://id.example.com'])('accepts %p, which fetch accepts too', (address) => {
    process.env.OIDC_ISSUER_URL = address;
    expect(signInSettingProblems()).toEqual([]);
  });

  it('reports an unknown AUTH_DISABLED alone, because it decides whether the other settings count', () => {
    process.env.AUTH_DISABLED = 'ture';
    delete process.env.OIDC_CLIENT_ID;
    expect(signInSettingProblems()).toEqual([SETTING_PROBLEM_COPY.unknownAuthDisabled]);
  });

  it('checks no other setting when sign-in is turned off', () => {
    process.env.AUTH_DISABLED = 'true';
    process.env.OIDC_ISSUER_URL = 'id.example.com';
    process.env.SESSION_TTL_HOURS = 'soon';
    expect(signInSettingProblems()).toEqual([]);
  });

  it('names a session length and a role group that cannot work', () => {
    process.env.SESSION_TTL_HOURS = 'soon';
    process.env.OIDC_ROLE_VIEWER = ' ';
    expect(signInSettingProblems()).toEqual([
      SETTING_PROBLEM_COPY.invalidSessionTtl,
      SETTING_PROBLEM_COPY.emptyRoleGroup('OIDC_ROLE_VIEWER'),
    ]);
  });
});
