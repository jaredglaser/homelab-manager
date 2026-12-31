import { describe, expect, test } from 'bun:test';
import type { ImageUpdateSummary } from '@/types/image-updates';
import {
  compareVersions,
  newerVersionOutsideTag,
  newestVersionLike,
  constraintFromTag,
  matchesConstraint,
  normalizeVersion,
  resolveRunningVersion,
} from '../version';

describe('normalizeVersion', () => {
  // real-world tags → the common comparison schema
  const table: Array<[string, { major: number; minor: number | null; patch: number | null; prerelease: string | null; variant: string | null } | null]> = [
    ['2', { major: 2, minor: null, patch: null, prerelease: null, variant: null }],
    ['2-alpine', { major: 2, minor: null, patch: null, prerelease: null, variant: 'alpine' }],
    ['2.11.7-alpine', { major: 2, minor: 11, patch: 7, prerelease: null, variant: 'alpine' }],
    ['v2.11.7', { major: 2, minor: 11, patch: 7, prerelease: null, variant: null }],
    ['V3', { major: 3, minor: null, patch: null, prerelease: null, variant: null }],
    ['2.11.7+build.5', { major: 2, minor: 11, patch: 7, prerelease: null, variant: null }],
    ['1.2.3-rc.1+build', { major: 1, minor: 2, patch: 3, prerelease: 'rc.1', variant: null }],
    ['2024.11.0', { major: 2024, minor: 11, patch: 0, prerelease: null, variant: null }],
    ['24.04', { major: 24, minor: 4, patch: null, prerelease: null, variant: null }],
    ['7.4', { major: 7, minor: 4, patch: null, prerelease: null, variant: null }],
    ['7', { major: 7, minor: null, patch: null, prerelease: null, variant: null }],
    ['1.0.0-rc.1', { major: 1, minor: 0, patch: 0, prerelease: 'rc.1', variant: null }],
    ['1.0.0-beta2', { major: 1, minor: 0, patch: 0, prerelease: 'beta2', variant: null }],
    ['1.0.0-rc.1-alpine', { major: 1, minor: 0, patch: 0, prerelease: 'rc.1', variant: 'alpine' }],
    ['1.0.0-rc.1-slim-bookworm', { major: 1, minor: 0, patch: 0, prerelease: 'rc.1', variant: 'slim-bookworm' }],
    ['1.0.0-rc.1-foo', { major: 1, minor: 0, patch: 0, prerelease: 'rc.1-foo', variant: null }],
    ['2.11.7-slim-bookworm', { major: 2, minor: 11, patch: 7, prerelease: null, variant: 'slim-bookworm' }],
    ['2.11.7-alpine3.20', { major: 2, minor: 11, patch: 7, prerelease: null, variant: 'alpine3.20' }],
    ['v2', { major: 2, minor: null, patch: null, prerelease: null, variant: null }],
    ['1.0.0-alpha-beta', { major: 1, minor: 0, patch: 0, prerelease: 'alpha-beta', variant: null }],
    ['1.0.0-0', { major: 1, minor: 0, patch: 0, prerelease: null, variant: '0' }],
    ['2.01', { major: 2, minor: 1, patch: null, prerelease: null, variant: null }],
    ['01.2.3', { major: 1, minor: 2, patch: 3, prerelease: null, variant: null }],
    ['10.0.0-rc.1-x64', { major: 10, minor: 0, patch: 0, prerelease: 'rc.1', variant: 'x64' }],
    ['2.11.7-ALPINE', { major: 2, minor: 11, patch: 7, prerelease: null, variant: 'ALPINE' }],
    ['V2.11.7-rc.1', { major: 2, minor: 11, patch: 7, prerelease: 'rc.1', variant: null }],
    ['2.11.7-alpine ', { major: 2, minor: 11, patch: 7, prerelease: null, variant: 'alpine' }],
    ['2.11.7 alpine', null],
    ['1.0.0-rc..1', null],
    ['1.0.0-rc.01', null],
    ['latest', null],
    ['main', null],
    ['stable', null],
    ['edge', null],
    ['nightly', null],
    ['amd64', null],
    ['vault', null],
    ['sha256-abc', null],
    ['sha256:' + 'a'.repeat(64), null],
    ['1.2.3.4', null],
    ['1.0.0-rc.1!', null],
    ['', null],
  ];

  test('translates the common conventions into one schema', () => {
    for (const [raw, expected] of table) {
      const parsed = normalizeVersion(raw);
      if (expected === null) {
        expect(parsed).toBeNull();
        continue;
      }
      expect(parsed?.major).toBe(expected.major);
      expect(parsed?.minor).toBe(expected.minor);
      expect(parsed?.patch).toBe(expected.patch);
      expect(parsed?.prerelease).toBe(expected.prerelease);
      expect(parsed?.variant).toBe(expected.variant);
      expect(parsed?.raw).toBe(raw);
    }
  });

  test('pads the core for comparison', () => {
    expect(normalizeVersion('2')?.semver.version).toBe('2.0.0');
    expect(normalizeVersion('7.4')?.semver.version).toBe('7.4.0');
    expect(normalizeVersion('1.0.0-rc.1')?.semver.version).toBe('1.0.0-rc.1');
  });
});

describe('constraintFromTag', () => {
  test('major-only tag constrains the major only', () => {
    const c = constraintFromTag('2')!;
    expect(c.major).toBe(2);
    expect(c.minor).toBeNull();
    expect(c.patch).toBeNull();
    expect(c.variant).toBeNull();
    expect(c.allowPrerelease).toBe(false);
  });

  test('pinned fields carry into the constraint', () => {
    expect(constraintFromTag('7.4')?.minor).toBe(4);
    expect(constraintFromTag('7.4')?.patch).toBeNull();
    expect(constraintFromTag('7.4.1')?.patch).toBe(1);
    expect(constraintFromTag('7-alpine')?.variant).toBe('alpine');
  });

  test('a prerelease running tag allows prerelease candidates', () => {
    expect(constraintFromTag('8.1.0-rc.1')?.allowPrerelease).toBe(true);
  });

  test('floating tags produce no constraint', () => {
    expect(constraintFromTag('latest')).toBeNull();
    expect(constraintFromTag('main')).toBeNull();
  });
});

describe('matchesConstraint', () => {
  const v = (tag: string) => normalizeVersion(tag)!;

  test('major constraint accepts newer minors and patches', () => {
    const c = constraintFromTag('2')!;
    expect(matchesConstraint(v('2.0.1'), c)).toBe(true);
    expect(matchesConstraint(v('2.9'), c)).toBe(true);
    expect(matchesConstraint(v('3.0'), c)).toBe(false);
    expect(matchesConstraint(v('1.9'), c)).toBe(false);
  });

  test('minor constraint accepts newer patches only', () => {
    const c = constraintFromTag('2.3')!;
    expect(matchesConstraint(v('2.3.9'), c)).toBe(true);
    expect(matchesConstraint(v('2.4.0'), c)).toBe(false);
  });

  test('patch constraint is exact', () => {
    const c = constraintFromTag('2.3.1')!;
    expect(matchesConstraint(v('2.3.1'), c)).toBe(true);
    expect(matchesConstraint(v('2.3.2'), c)).toBe(false);
  });

  test('variant must match exactly', () => {
    const c = constraintFromTag('7-alpine')!;
    expect(matchesConstraint(v('7.4.1-alpine'), c)).toBe(true);
    expect(matchesConstraint(v('7.4.1'), c)).toBe(false);
    expect(matchesConstraint(v('7.4.1-bookworm'), c)).toBe(false);
  });

  test('prerelease candidates never match a stable running tag', () => {
    const c = constraintFromTag('8')!;
    expect(matchesConstraint(v('8.1.0-rc.1'), c)).toBe(false);
    expect(matchesConstraint(v('8.1.0'), c)).toBe(true);
  });

  test('a prerelease running tag matches both prereleases and finals in its range', () => {
    const c = constraintFromTag('8.1.0-rc.1')!;
    expect(matchesConstraint(v('8.1.0-rc.2'), c)).toBe(true);
    expect(matchesConstraint(v('8.1.0'), c)).toBe(true);
  });

  test('a prerelease running tag on a major-only pin admits prereleases inside the major', () => {
    const c = constraintFromTag('2-rc.1')!;
    expect(matchesConstraint(v('2.0.0-rc.2'), c)).toBe(true);
    expect(matchesConstraint(v('2.5.0-beta'), c)).toBe(true);
    expect(matchesConstraint(v('3.0.0-rc.1'), c)).toBe(false);
    expect(matchesConstraint(v('1.9.0'), c)).toBe(false);
  });

  test('a prerelease running tag on a minor pin admits prereleases inside the minor', () => {
    const c = constraintFromTag('2.1-rc.1')!;
    expect(matchesConstraint(v('2.1.0-rc.2'), c)).toBe(true);
    expect(matchesConstraint(v('2.1.5-rc.1'), c)).toBe(true);
    expect(matchesConstraint(v('2.2.0-rc.1'), c)).toBe(false);
  });

  test('a prerelease running tag on a patch pin admits only that patch', () => {
    const c = constraintFromTag('2.3.1-rc.1')!;
    expect(matchesConstraint(v('2.3.1-rc.2'), c)).toBe(true);
    expect(matchesConstraint(v('2.3.1'), c)).toBe(true);
    expect(matchesConstraint(v('2.3.2-rc.1'), c)).toBe(false);
  });

  test('a candidate with a variant fails a variant-less constraint', () => {
    const c = constraintFromTag('2.3')!;
    expect(matchesConstraint(v('2.3.9-alpine'), c)).toBe(false);
  });
});

describe('newestVersionLike', () => {
  const parseAll = (tags: string[]) => tags.map(normalizeVersion).filter((tag) => tag !== null);
  const newest = (running: string, tags: string[], sameAsLatest: string[] = []) =>
    newestVersionLike(normalizeVersion(running)!, parseAll(tags), parseAll(sameAsLatest))?.raw ?? null;

  test.each<{ name: string; running: string; tags: string[]; expected: string | null }>([
    { name: 'a pinned version', running: 'v1.10.1', tags: ['v1.10.1', 'v1.11.0', 'v1.12.0'], expected: 'v1.12.0' },
    { name: 'a major tag', running: '2', tags: ['2', '2.9.4', '3.0.1'], expected: '3.0.1' },
    { name: 'the same variant only', running: '1.27-alpine', tags: ['1.27-alpine', '1.31.11', '1.31.11-alpine', '1.32.0-perl'], expected: '1.31.11-alpine' },
    { name: 'no variant for a tag without one', running: '1.27', tags: ['1.27', '1.31.11-alpine'], expected: '1.27' },
    { name: 'no pre-release for a stable tag', running: '1.10.1', tags: ['1.10.1', '1.12.0', '2.0.0-rc.1'], expected: '1.12.0' },
    { name: 'a pre-release for a pre-release tag', running: '2.0.0-rc.1', tags: ['2.0.0-rc.1', '3.0.0-beta.2'], expected: '3.0.0-beta.2' },
    { name: 'a release for a pre-release tag', running: '2.0.0-rc.1', tags: ['2.0.0-rc.1', '3.0.0-beta.2', '3.0.0'], expected: '3.0.0' },
    { name: 'no other variant of a pre-release', running: '2.0.0-beta.0', tags: ['2.0.0-beta.0', '3.0.0-beta.4', '3.0.0-beta.4-slim-rootless', '3.0.0-beta.4-extra'], expected: '3.0.0-beta.4' },
    { name: 'only the same channel for develop builds', running: '3.2.2-develop', tags: ['3.2.2-develop', '5.0.0-develop', '5.0.0', '5.3.4-nightly'], expected: '5.0.0-develop' },
    { name: 'no longer date for a short one', running: '240915', tags: ['240915', '261223', '20220121'], expected: '261223' },
    { name: 'no version that ends in a date', running: '26.11.1', tags: ['26.11.1', '26.12.1', '26.12.20261215'], expected: '26.12.1' },
    { name: 'nothing by a linuxserver.io build number', running: 'v21.04.5-ls134', tags: ['v21.04.5-ls134', 'v24.02.2-ls134'], expected: null },
    { name: 'no other program with several versions', running: '0.6.13', tags: ['0.6.13', '0.6.28', '5.29.0', '5.33.2'], expected: '0.6.28' },
    { name: 'a major of years that has its own tag', running: '8.4.1', tags: ['8.0.1', '8.4.1', '26', '26.7.0', '26.10.0'], expected: '26.10.0' },
    { name: 'a major whose start a cut list lacks', running: '20.19.1', tags: ['20.19.1', '26.14.0', '26.15.1'], expected: '26.15.1' },
    { name: 'no date beside versions', running: '10.8.1', tags: ['10.8.1', '10.8.9', '2021.12.16', '20211216'], expected: '10.8.9' },
    { name: 'no version beside dates', running: '2025.08.0', tags: ['v5.8.1', '2025.08.0'], expected: '2025.08.0' },
    { name: 'a newer date for a date', running: '2025.12.0', tags: ['2025.12.0', '2026.01.0'], expected: '2026.01.0' },
    { name: 'no build number for a version', running: '5.0.1', tags: ['5', '6', '113', '5.0.1', '5.3.2'], expected: '5.3.2' },
    { name: 'no build number for a major tag', running: '5', tags: ['5', '113', '5.3.2'], expected: '5.3.2' },
    { name: 'a major tag where the registry has only those', running: '40', tags: ['40', '41', '42'], expected: '42' },
    { name: 'no base image version of the only tag of its major', running: '5.0.1', tags: ['5.0.1', '5.3.2', '14.3.9', '20.04.1'], expected: '5.3.2' },
    { name: 'the first release of a new major', running: '5.0.1', tags: ['5.0.1', '6.0.0'], expected: '6.0.0' },
    { name: 'no two-number tag of a major with three numbers', running: '4.7.5', tags: ['4.7.5', '5.0.3', '5.2.6', '5.14'], expected: '5.2.6' },
    { name: 'two numbers where a project dropped the third', running: '10.11.11', tags: ['10.11.11', '12', '12.0', '12.4'], expected: '12.4' },
    { name: 'the full tag of several equal ones', running: '2', tags: ['3', '3.0', '3.0.0'], expected: '3.0.0' },
    { name: 'the spelling of the running tag, last', running: 'v1.10.1', tags: ['1.12.0', 'v1.12.0'], expected: 'v1.12.0' },
    { name: 'the spelling of the running tag, first', running: 'v1.10.1', tags: ['v1.12.0', '1.12.0'], expected: 'v1.12.0' },
    { name: 'a major of years with short tags', running: '0.31.0', tags: ['0.31', '0.31.0', '26.11', '26.11.3'], expected: '26.11.3' },
    { name: 'nothing related', running: '1.27-alpine', tags: ['1.28', 'latest'], expected: null },
  ])('picks $name', ({ running, tags, expected }) => {
    expect(newest(running, tags)).toBe(expected);
  });

  test.each<{ name: string; running: string; tags: string[]; latest: string[]; expected: string }>([
    { name: 'no beta with a normal number', running: '3.6.0', tags: ['3.6.0', '3.7.9', '3.8.5'], latest: ['latest', '3.7', '3.7.9'], expected: '3.7.9' },
    { name: 'no newer patch than an exact latest', running: '3.6.0', tags: ['3.6.0', '3.7.9', '3.7.10'], latest: ['3.7', '3.7.9'], expected: '3.7.9' },
    { name: 'a patch that a two-number latest covers', running: '1.27.0', tags: ['1.27.0', '1.31.11', '1.32.0'], latest: ['1', '1.31'], expected: '1.31.11' },
    { name: 'a major that only latest shows to be real', running: '2.0.8', tags: ['2.0.8', '2.5.1', '3.7.6', '3.8.1'], latest: ['3.8.1'], expected: '3.8.1' },
    { name: 'the same limit for a variant', running: '3.6.0-alpine', tags: ['3.6.0-alpine', '3.7.9-alpine', '3.8.5-alpine'], latest: ['3.7.9'], expected: '3.7.9-alpine' },
    { name: 'a new major when latest only equals an old major tag', running: '1.23.0', tags: ['1.23.0', '2.0.0', '2.5.14'], latest: ['latest', '1'], expected: '2.5.14' },
    { name: 'a newer version for a tag above latest', running: '3.8.4', tags: ['3.7.9', '3.8.4', '3.8.5'], latest: ['3.7.9'], expected: '3.8.5' },
    { name: 'a newer pre-release for a pre-release', running: '3.0.0-beta.3', tags: ['3.0.0-beta.3', '3.0.0-beta.4'], latest: ['2.5.14'], expected: '3.0.0-beta.4' },
    { name: 'a version when latest is a date', running: '1.10.1', tags: ['1.10.1', '1.12.0'], latest: ['20211216', '2021.12.16'], expected: '1.12.0' },
    { name: 'a release when latest is a pre-release', running: '1.10.1', tags: ['1.10.1', '1.12.0'], latest: ['1.11.0-rc.1'], expected: '1.12.0' },
  ])('picks $name', ({ running, tags, latest, expected }) => {
    expect(newest(running, tags, latest)).toBe(expected);
  });
});

describe('newerVersionOutsideTag', () => {
  const pinned: ImageUpdateSummary = {
    image: 'app:v1.10.1', currentTag: 'v1.10.1', latestMatchingTag: 'v1.10.1', latestOverallTag: 'v1.12.0', updateAvailable: false, sourceRepo: null, error: null,
  };

  test('names the newer version for a pinned tag and for a major tag', () => {
    expect(newerVersionOutsideTag(pinned)).toBe('v1.12.0');
    expect(newerVersionOutsideTag({ ...pinned, image: 'app:2', currentTag: '2', latestOverallTag: '3.0.1' })).toBe('3.0.1');
  });

  test.each<{ name: string; change: Partial<ImageUpdateSummary> }>([
    { name: 'an update for the tag exists', change: { updateAvailable: true } },
    { name: 'the check failed', change: { error: 'no answer' } },
    { name: 'the check could not compare', change: { updateAvailable: null } },
    { name: 'the tag is the newest version', change: { latestOverallTag: 'v1.10.1' } },
    { name: 'the newest version is older', change: { latestOverallTag: 'v1.9.0' } },
    { name: 'the tag moves to the newest version', change: { image: 'app:1', currentTag: '1' } },
    { name: 'the tag is floating', change: { image: 'app:latest', currentTag: 'latest' } },
    { name: 'the image is pinned by digest', change: { image: 'app:v1.10.1@sha256:abc' } },
    { name: 'no newest version is known', change: { latestOverallTag: null } },
  ])('names nothing when $name', ({ change }) => {
    expect(newerVersionOutsideTag({ ...pinned, ...change })).toBeNull();
  });
});

describe('compareVersions', () => {
  const v = (tag: string) => normalizeVersion(tag)!;

  test('numeric fields compare numerically', () => {
    expect(compareVersions(v('2.10.0'), v('2.9.9'))).toBeGreaterThan(0);
    expect(compareVersions(v('2.0'), v('2.0.0'))).toBe(0);
    expect(compareVersions(v('1.9'), v('2.0'))).toBeLessThan(0);
  });

  test('prerelease ranks below the final release', () => {
    expect(compareVersions(v('1.0.0-rc.1'), v('1.0.0'))).toBeLessThan(0);
    expect(compareVersions(v('1.0.0-rc.2'), v('1.0.0-rc.1'))).toBeGreaterThan(0);
    expect(compareVersions(v('1.0.0-alpha'), v('1.0.0-beta'))).toBeLessThan(0);
  });

  test('build metadata is ignored for precedence', () => {
    expect(compareVersions(v('2.11.7+build.5'), v('2.11.7'))).toBe(0);
  });
});

describe('resolveRunningVersion', () => {
  const v = (tag: string) => normalizeVersion(tag)!;

  test('a label agreeing with the pinned axes is trusted', () => {
    const c = constraintFromTag('2-alpine')!;
    const result = resolveRunningVersion(c, v('v2.11.7'), v('2-alpine'));
    expect(result.current?.raw).toBe('v2.11.7');
    expect(result.versionSource).toBe('label');
  });

  test('a label disagreeing with the pinned major is distrusted', () => {
    const c = constraintFromTag('2-alpine')!;
    const result = resolveRunningVersion(c, v('2024.11.0'), v('2-alpine'));
    expect(result.current?.raw).toBe('2-alpine');
    expect(result.versionSource).toBe('tag');
  });

  test('a label disagreeing with a pinned minor is distrusted', () => {
    const c = constraintFromTag('7.4-alpine')!;
    const result = resolveRunningVersion(c, v('7.9.0'), v('7.4-alpine'));
    expect(result.versionSource).toBe('tag');
  });

  test('a label agreeing on the pinned minor is trusted', () => {
    const c = constraintFromTag('7.4-alpine')!;
    const result = resolveRunningVersion(c, v('7.4.1'), v('7.4-alpine'));
    expect(result.versionSource).toBe('label');
  });

  test('a null label falls back to the tag', () => {
    const c = constraintFromTag('2-alpine')!;
    const result = resolveRunningVersion(c, null, v('2-alpine'));
    expect(result.versionSource).toBe('tag');
  });

  test('no usable source yields null', () => {
    const c = constraintFromTag('2-alpine')!;
    const result = resolveRunningVersion(c, null, null);
    expect(result.current).toBeNull();
    expect(result.versionSource).toBeNull();
  });

  test('a final label on a prerelease running tag is distrusted so rc updates stay visible', () => {
    const c = constraintFromTag('2.3.1-rc.1')!;
    const result = resolveRunningVersion(c, v('2.3.1'), v('2.3.1-rc.1'));
    expect(result.current?.raw).toBe('2.3.1-rc.1');
    expect(result.versionSource).toBe('tag');
  });

  test('a prerelease label on a stable running tag is distrusted', () => {
    const c = constraintFromTag('2.3.1')!;
    const result = resolveRunningVersion(c, v('2.3.1-rc.1'), v('2.3.1'));
    expect(result.versionSource).toBe('tag');
  });
});
