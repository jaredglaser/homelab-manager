import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { forLog, noMatchingGroupLog, signInFailedResponse } from '@/lib/auth/sign-in-log';

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.OIDC_ISSUER_URL = 'https://id.example.com';
  process.env.OIDC_CLIENT_ID = 'dashboard';
  process.env.OIDC_CLIENT_SECRET = ' s3cr+t/x= ';
  process.env.OIDC_REDIRECT_URI = 'https://dashboard.example.com/api/auth/callback';
  process.env.POSTGRES_USER = 'pguser';
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('forLog', () => {
  it('names a setting instead of its value, raw or encoded', () => {
    expect(forLog('a s3cr+t/x= b s3cr%2Bt%2Fx%3D c s3cr%2bt%2fx%3d d')).toBe(
      'a [OIDC_CLIENT_SECRET] b [OIDC_CLIENT_SECRET] c [OIDC_CLIENT_SECRET] d',
    );
    expect(forLog('https://dashboard.example.com/api/auth/callback for dashboard at id.example.com')).toBe(
      '[OIDC_REDIRECT_URI] for [OIDC_CLIENT_ID] at [OIDC_ISSUER_URL]',
    );
  });

  it('hides the given secrets and e-mail addresses', () => {
    expect(forLog('user jane@site.test (jane%40site.test) code CODE999', [['CODE999', 'code']])).toBe(
      'user [e-mail address] ([e-mail address]) code [code]',
    );
  });

  it('keeps the text on one line, without invisible characters, and cuts it', () => {
    expect(forLog('a\r\nb\u2028c\u001b[31md\u202ee')).toBe('a b c [31md e');
    expect(forLog('z'.repeat(400))).toBe(`${'z'.repeat(300)}...`);
  });
});

describe('signInFailedResponse', () => {
  it('logs an unexpected error with its code and place, without the values it quotes', () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      signInFailedResponse(
        'auth/callback',
        Object.assign(new Error('password authentication failed for user "pguser"\nForged line'), { code: '28P01' }),
      );
      const [first, second] = String(logged.mock.calls[0][0]).split('\n');
      expect(first).toBe(
        '[auth/callback] Sign-in failed: Error (28P01): password authentication failed for user "[POSTGRES_*]" Forged line',
      );
      expect(second).toContain('at ');
    } finally {
      logged.mockRestore();
    }
  });
});

describe('noMatchingGroupLog', () => {
  it('says so when no groups arrived', () => {
    expect(noMatchingGroupLog([], ['a', 'b'])).toBe(
      'Sign-in refused: no matching group. Received: no groups. Expected one of: a, b.',
    );
  });

  it('shows what makes a name differ from an expected one', () => {
    const received = ['Home Admins', 'admins ', ' admins', 'admins\u200b', 'ad\u00a0mins', '', 'a, b', 'x\nSign-in refused'];
    expect(noMatchingGroupLog(received, ['admins'])).toBe(
      'Sign-in refused: no matching group. Received: Home Admins, "admins ", " admins", "admins\\u{200b}", "ad\\u{a0}mins", "", "a, b", "x\\u{a}Sign-in refused". Expected one of: admins.',
    );
  });

  it('shortens and limits the groups that arrived', () => {
    const received = ['y'.repeat(150), ...Array.from({ length: 21 }, (_, i) => `g${i}`)];
    const log = noMatchingGroupLog(received, ['a']);
    expect(log).toContain(`Received: ${'y'.repeat(100)}..., g0, `);
    expect(log).toContain('g18 and 2 more. Expected');
  });
});
