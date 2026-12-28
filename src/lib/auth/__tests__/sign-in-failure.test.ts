import { describe, it, expect } from 'bun:test';
import { cleanForLog, noMatchingGroupLog } from '@/lib/auth/sign-in-failure';

describe('cleanForLog', () => {
  it('keeps provider text on one line without invisible characters', () => {
    expect(cleanForLog('a\r\nb\u2028c\u001b[31md\u202ee', 100)).toBe('a b c [31md e');
  });

  it('cuts long text', () => {
    expect(cleanForLog('abcdef', 3)).toBe('abc...');
  });
});

describe('noMatchingGroupLog', () => {
  it('says so when no groups arrived', () => {
    expect(noMatchingGroupLog([], ['a', 'b'])).toBe(
      'Sign-in refused: no matching group. Received: no groups. Expected one of: a, b.',
    );
  });

  it('cleans, shortens and limits the groups that arrived', () => {
    const received = ['x\nSign-in refused: forged', 'y'.repeat(150), ...Array.from({ length: 20 }, (_, i) => `g${i}`)];
    const log = noMatchingGroupLog(received, ['a']);
    expect(log).not.toContain('\n');
    expect(log).toContain(`x Sign-in refused: forged, ${'y'.repeat(100)}..., g0, `);
    expect(log).toContain('g17 and 2 more. Expected');
  });
});
