import { describe, expect, it } from 'bun:test';
import { isAllowed, parseLicenseList, refusedPackages } from '../check-licenses';

describe('isAllowed', () => {
  it.each([
    'MIT',
    'Unlicense',
    '(MIT AND Zlib)',
    '(MIT OR GPL-3.0-only)',
    '(MIT AND (GPL-3.0-only OR ISC))',
    'MIT OR ISC AND GPL-3.0-only',
    'GPL-3.0-only AND ISC OR MIT',
    'Apache-2.0 WITH LLVM-exception OR MIT',
    'MIT OR (GPL-2.0-only WITH Classpath-exception-2.0)',
  ])('allows %s', (license) => {
    expect(isAllowed(license)).toBe(true);
  });

  it.each([
    '(MIT AND GPL-3.0-only)',
    'Apache-2.0 AND LGPL-3.0-or-later',
    '((MIT OR ISC) AND GPL-3.0-only)',
    'GPL-3.0-only AND MIT OR AGPL-3.0-only',
    'GPL-3.0-only',
    'GPL-2.0-only WITH Classpath-exception-2.0',
    'Apache-2.0 WITH LLVM-exception',
    'MIT AND Apache-2.0 WITH LLVM-exception',
    'MIT-Modern-Variant',
    'MIT AND LicenseRef-Proprietary',
    'MIT AND Proprietary',
    'MIT/GPL-3.0',
    'MIT GPL-3.0-only',
    '(MIT',
    '(MIT GPL-3.0-only',
    'MIT)',
    'MIT OR ISC)',
    'MIT OR',
    'MIT AND',
    'OR MIT',
    'MIT OR OR',
    'MIT OR )',
    'MIT OR ()',
    'MIT OR ) AND GPL-3.0-only',
    'MIT OR ISC WITH',
    'MIT OR ISC WITH OR',
    'MIT OR GPL/MIT',
    'UNLICENSED',
    'Unknown',
    'SEE LICENSE IN LICENSE.md',
    '',
  ])('refuses %p', (license) => {
    expect(isAllowed(license)).toBe(false);
  });
});

describe('refusedPackages', () => {
  it('names each refused package with every version and its license', () => {
    const list = parseLicenseList(JSON.stringify({
      MIT: [{ name: 'fine', versions: ['1.0.0'], license: 'MIT' }],
      '(MIT AND GPL-3.0-only)': [{ name: 'mixed', versions: ['1.0.0', '2.0.0'] }],
      Unknown: [{ name: '@scope/silent', versions: ['3.1.0'] }],
    }));
    expect(refusedPackages(list)).toEqual([
      'mixed@1.0.0, 2.0.0: (MIT AND GPL-3.0-only)',
      '@scope/silent@3.1.0: Unknown',
    ]);
  });
});

describe('parseLicenseList', () => {
  it.each([
    ['an empty answer', ''],
    ['no packages', '{}'],
    ['a license without packages', '{"MIT":[]}'],
    ['a list in another shape', '{"MIT":["react"]}'],
    ['a cut-off answer', '{"MIT":[{"name":"react"'],
  ])('fails on %s', (_name, json) => {
    expect(() => parseLicenseList(json)).toThrow();
  });
});
