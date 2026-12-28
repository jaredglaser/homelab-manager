import { describe, it, expect, spyOn } from 'bun:test';
import { noMatchingGroupLog, signInFailedResponse } from '@/lib/auth/sign-in-log';

function loggedFor(err: unknown): string {
  const logged = spyOn(console, 'error').mockImplementation(() => {});
  try {
    signInFailedResponse('auth/callback', err);
    return String(logged.mock.calls[0][0]);
  } finally {
    logged.mockRestore();
  }
}

describe('signInFailedResponse', () => {
  it("logs our own check's message and where it failed", () => {
    const [first, second] = loggedFor(new Error('OIDC_CLIENT_SECRET must be set')).split('\n');
    expect(first).toBe('[auth/callback] Sign-in failed: Error: OIDC_CLIENT_SECRET must be set');
    expect(second).toContain('at ');
  });

  it("logs a library's error by name and code, never by its text, not even through the stack", () => {
    const err = Object.assign(new Error('password authentication failed for user "pguser"\n    at pguser (secret:1:2)'), {
      name: 'DatabaseError',
      code: '28P01',
    });
    const log = loggedFor(err);
    expect(log.split('\n')[0]).toBe('[auth/callback] Sign-in failed: DatabaseError (28P01)');
    expect(log).not.toContain('pguser');
    expect(loggedFor(new TypeError('cannot read jane@site.test'))).not.toContain('jane');
    expect(loggedFor('jane@site.test')).not.toContain('jane');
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
