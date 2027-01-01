/** Version-tag parsing and constraint matching for image update checks. */
import { compare as semverCompare, parse as semverParse, Range } from 'semver';
import type { SemVer } from 'semver';
import type { ImageUpdateSummary } from '@/types/image-updates';

export interface ParsedVersionTag {
  major: number;
  minor: number | null;
  patch: number | null;
  /** Raw prerelease suffix (`rc.1`, `beta2`), ordered before the same version without one. */
  prerelease: string | null;
  /** Platform/variant suffix (`alpine`, `slim-bookworm`), matched by exact string. */
  variant: string | null;
  raw: string;
  /** Parsed zero-padded core including the prerelease; the comparison source of truth. */
  semver: SemVer;
}

export interface TagConstraint {
  major: number;
  minor: number | null;
  patch: number | null;
  variant: string | null;
  /** True when the running tag itself is a prerelease, in which case only prerelease candidates match. */
  allowPrerelease: boolean;
  /** Compiled once per constraint with includePrerelease baked in; encodes the pinned axes. */
  range: Range;
}

const PRERELEASE_PREFIX = /^(alpha|beta|rc|pre|preview|dev|canary|nightly|next|test|snapshot)/i;

// Only consulted to split prerelease+variant combos (`1.0.0-rc.1-alpine`); a
// suffix with no prerelease segment stays a variant whatever it says, so a
// stale vocabulary entry can only misclassify a combo, never a plain variant.
const VARIANT_VOCABULARY = new Set([
  'alpine', 'slim', 'bookworm', 'bullseye', 'buster', 'stretch', 'trixie',
  'jammy', 'noble', 'focal',
  'arm64', 'armv7', 'armhf', 'aarch64', 'amd64', 'arm', 'x86_64', 'x64', '386',
  'riscv64', 'ppc64le', 's390x', 'rootless',
]);
const VARIANT_PATTERNS = [/^alpine3\.\d+$/];

function isVariantSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return VARIANT_VOCABULARY.has(lower) || VARIANT_PATTERNS.some((pattern) => pattern.test(lower));
}

/**
 * Translate a version-ish string (registry tag, OCI version label, GitHub
 * release tag) into the common comparison schema. Handles the conventions in
 * the wild: leading `v`, semver build metadata, dash suffixes that are a
 * prerelease, a Docker variant, or both (`1.0.0-rc.1-alpine`). Returns null
 * for floating tags, digest refs, and anything without a numeric major.
 */
export function normalizeVersion(raw: string): ParsedVersionTag | null {
  let rest = raw.trim();
  if (!rest || rest.startsWith('sha256:')) return null;
  if ((rest.startsWith('v') || rest.startsWith('V')) && /^\d/.test(rest.slice(1))) rest = rest.slice(1);
  if (!/^\d/.test(rest)) return null;

  const plus = rest.indexOf('+');
  if (plus !== -1) rest = rest.slice(0, plus);

  let variant: string | null = null;
  let prerelease: string | null = null;
  const dash = rest.indexOf('-');
  if (dash !== -1) {
    const segments = rest.slice(dash + 1).split('-');
    rest = rest.slice(0, dash);
    const firstPre = segments.findIndex((segment) => PRERELEASE_PREFIX.test(segment));
    if (firstPre === -1) {
      variant = segments.join('-');
    } else {
      let end = segments.length;
      while (end > firstPre + 1 && isVariantSegment(segments[end - 1])) end--;
      prerelease = segments.slice(firstPre, end).join('-') || null;
      variant = [...segments.slice(0, firstPre), ...segments.slice(end)].join('-') || null;
    }
  }

  const parts = rest.split('.');
  if (parts.length === 0 || parts.length > 3) return null;
  if (!parts.every((part) => /^\d+$/.test(part))) return null;
  const [major, minor = null, patch = null] = parts.map(Number);
  const padded = `${major}.${minor ?? 0}.${patch ?? 0}`;
  const parsed = semverParse(prerelease ? `${padded}-${prerelease}` : padded);
  if (!parsed) return null;

  return { major, minor, patch, prerelease, variant, raw, semver: parsed };
}

function buildRange(major: number, minor: number | null, patch: number | null, allowPrerelease: boolean): Range {
  // The -0 upper bound excludes the next axis's prereleases even when
  // includePrerelease is on (3.0.0-rc.1 must not satisfy a :2 pin); the -0
  // lower bound lets a constraint that is itself a prerelease admit its
  // siblings (2.0.0-rc.2 against a 2.0.0-rc.1 running tag).
  const lower = allowPrerelease ? '-0' : '';
  if (patch !== null) {
    return allowPrerelease
      ? new Range(`>=${major}.${minor}.${patch}-0 <${major}.${minor}.${patch + 1}-0`, { includePrerelease: true })
      : new Range(`${major}.${minor}.${patch}`, { includePrerelease: false });
  }
  if (minor !== null) {
    return new Range(`>=${major}.${minor}.0${lower} <${major}.${minor + 1}.0-0`, { includePrerelease: allowPrerelease });
  }
  return new Range(`>=${major}.0.0${lower} <${major + 1}.0.0-0`, { includePrerelease: allowPrerelease });
}

/** Constraint a running tag imposes on update candidates, null when the tag is floating. */
export function constraintFromTag(tag: string): TagConstraint | null {
  const parsed = normalizeVersion(tag);
  if (!parsed) return null;
  const allowPrerelease = parsed.prerelease !== null;
  return {
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
    variant: parsed.variant,
    allowPrerelease,
    range: buildRange(parsed.major, parsed.minor, parsed.patch, allowPrerelease),
  };
}

export function matchesConstraint(version: ParsedVersionTag, constraint: TagConstraint): boolean {
  if (version.prerelease !== null && !constraint.allowPrerelease) return false;
  if (version.major !== constraint.major) return false;
  if (constraint.minor !== null && version.minor !== constraint.minor) return false;
  if (constraint.patch !== null && version.patch !== constraint.patch) return false;
  if ((version.variant ?? null) !== (constraint.variant ?? null)) return false;
  return constraint.range.test(version.semver);
}

export function compareVersions(a: ParsedVersionTag, b: ParsedVersionTag): number {
  return semverCompare(a.semver, b.semver);
}

const partCount = (version: ParsedVersionTag) => [version.major, version.minor, version.patch].filter((part) => part !== null).length;

/** Tells versions (`2.3.1`) from years (`2021.12.16`), dates (`240915`, `20220121`) and versions that end in a date (`26.12.20261215`). */
function numberFormat(version: ParsedVersionTag): string {
  const majorDigits = version.major < 1000 ? 0 : String(version.major).length;
  const endsInDate = (version.patch ?? version.minor ?? 0) >= 1_000_000;
  return `${majorDigits}/${endsInDate}`;
}

/** What is left of a pre-release without its number. Empty for `beta.4` and `rc.1`, which both lead to the release. `develop` and `nightly` are builds of their own. */
const prereleaseChannel = (prerelease: string | null) =>
  (prerelease ?? '').toLowerCase().replace(/^((alpha|beta|rc|preview|pre)[\d.]*)+/, '').replace(/[\d.]+/g, '');

/** Whether a version is newer than all that a tag covers. 1.32.0 is above `1.31`, and 1.31.11 is not. */
function isAbove(version: ParsedVersionTag, tag: ParsedVersionTag): boolean {
  const covered = tag.patch === null && version.major === tag.major && version.minor === tag.minor;
  return !covered && compareVersions(version, tag) > 0;
}

/**
 * The version a project calls `latest`, which newer versions must not go beyond. n8n gives its beta a normal number and
 * Ubuntu its versions between two LTS releases, so only `latest` tells them apart. Null when the running tag is a
 * pre-release or already above `latest`, because its user chose to be ahead. A tag like `1` is skipped: Uptime Kuma
 * keeps `latest` on version 1 for old installs, although version 2 is stable.
 */
function latestVersionFor(running: ParsedVersionTag, sameAsLatest: ParsedVersionTag[]): ParsedVersionTag | null {
  if (running.prerelease !== null) return null;
  const latest = sameAsLatest
    .filter((tag) => tag.variant === null && tag.prerelease === null && partCount(tag) > 1 && numberFormat(tag) === numberFormat(running))
    .sort((a, b) => compareVersions(b, a) || partCount(b) - partCount(a))
    .at(0);
  return !latest || isAbove(running, latest) ? null : latest;
}

/**
 * The newest of a repository's tags that counts versions the way the running tag does, or null when there is none.
 * Repositories mix release numbers with dates (`2021.12.16`), build numbers (`385`) and the version of another
 * program in the image (`20.04.1`), and all of these would sort above the real newest release.
 */
export function newestVersionLike(
  running: ParsedVersionTag,
  tags: ParsedVersionTag[],
  sameAsLatest: ParsedVersionTag[] = [],
): ParsedVersionTag | null {
  // linuxserver.io numbers its builds (`1.2.3-ls134`). Another version with the same build number is a coincidence.
  if (running.variant !== null && /(^|-)ls\d+$/.test(running.variant)) return null;

  const related = tags.filter((tag) =>
    tag.variant === running.variant
    && (tag.prerelease === null || running.prerelease !== null)
    && prereleaseChannel(tag.prerelease) === prereleaseChannel(running.prerelease)
    && numberFormat(tag) === numberFormat(running));
  const tagsOf = (major: number) => related.filter((tag) => tag.major === major);
  const dottedTagsOf = (major: number) => tagsOf(major).filter((tag) => partCount(tag) > 1);
  const startsAtZero = (major: number) => dottedTagsOf(major).some((tag) => tag.minor === 0);
  // A project that publishes 26.11 beside 26.11.3 means it. Tags left over from another program have only full numbers.
  const hasShortTags = (major: number) => tagsOf(major).some((short) =>
    partCount(short) === 2 && tagsOf(major).some((tag) => partCount(tag) === 3 && tag.minor === short.minor));
  const onlyMajorTags = dottedTagsOf(running.major).length === 0;

  // A real new major starts at 6.0 or has a tag 6. linuxserver/calibre-web has neither for the 5.29 to 5.33 beside its 0.6
  // releases. Docker Hub's list leaves out old tags, so where the 5.0 of the running major is missing too, a second
  // release is enough. That still leaves out the only 14.3.9 of linuxserver/qbittorrent.
  const latest = latestVersionFor(running, sameAsLatest);
  const isRealMajor = (major: number) =>
    major === running.major
    || major === latest?.major
    || hasShortTags(major)
    || startsAtZero(major)
    || (dottedTagsOf(major).length > 1
      && (tagsOf(major).some((tag) => partCount(tag) === 1) || (running.major !== 0 && !startsAtZero(running.major))));

  const isRelease = (tag: ParsedVersionTag) => {
    if (latest !== null && isAbove(tag, latest)) return false;
    if (partCount(tag) === 1) return partCount(running) === 1 && onlyMajorTags;
    // linuxserver/radarr has a stray 5.14 beside 5.2.6. Jellyfin 12.4 is real, because all its 12.x releases have two numbers.
    const shorterThanItsMajor = partCount(tag) === 2 && partCount(running) !== 2 && dottedTagsOf(tag.major).some((other) => partCount(other) === 3);
    return !shorterThanItsMajor && (running.major >= 1000 || isRealMajor(tag.major));
  };
  const startsLikeRunning = (tag: ParsedVersionTag) => Number(/^v/i.test(tag.raw) === /^v/i.test(running.raw));
  return related.reduce<ParsedVersionTag | null>((newest, tag) => {
    if (newest === null) return isRelease(tag) ? tag : null;
    const order = compareVersions(tag, newest) || partCount(tag) - partCount(newest) || startsLikeRunning(tag) - startsLikeRunning(newest);
    return order > 0 && isRelease(tag) ? tag : newest;
  }, null);
}

/** Whether the tag has no update, but the check could not find out if a newer version exists outside it, for example because the tag list is too long. */
export function newerVersionsUnknown(summary: ImageUpdateSummary | null | undefined): boolean {
  if (!summary?.currentTag || summary.latestOverallTag !== null) return false;
  return summary.error === null && summary.updateAvailable === false && !summary.image.includes('@') && constraintFromTag(summary.currentTag) !== null;
}

/** The version to name when the image has no update for its tag, but the registry has a newer version that the tag does not move to. */
export function newerVersionOutsideTag(summary: ImageUpdateSummary | null | undefined): string | null {
  if (!summary?.currentTag || !summary.latestOverallTag) return null;
  if (summary.error !== null || summary.updateAvailable !== false || summary.image.includes('@')) return null;
  const constraint = constraintFromTag(summary.currentTag);
  const running = normalizeVersion(summary.currentTag);
  const newest = normalizeVersion(summary.latestOverallTag);
  if (constraint === null || running === null || newest === null) return null;
  return compareVersions(newest, running) > 0 && !matchesConstraint(newest, constraint) ? newest.raw : null;
}

/**
 * Decide which version the container actually runs: the image's declared
 * version when it agrees with the axes the running tag pins (major always;
 * minor/patch when pinned), otherwise the tag-derived guess. A label claiming
 * a different scheme (`2024.11.0` behind a `2-alpine` tag) is distrusted
 * rather than allowed to suppress or fabricate updates.
 */
export function resolveRunningVersion(
  constraint: TagConstraint,
  labelVersion: ParsedVersionTag | null,
  tagFallback: ParsedVersionTag | null,
): { current: ParsedVersionTag | null; versionSource: 'label' | 'tag' | null } {
  // A label whose prerelease state disagrees with the running tag describes a
  // different build line (a final label on an rc tag or vice versa); trusting
  // it would hide prerelease-to-prerelease updates.
  const trusted = labelVersion !== null
    && labelVersion.major === constraint.major
    && (constraint.minor === null || labelVersion.minor === constraint.minor)
    && (constraint.patch === null || labelVersion.patch === constraint.patch)
    && (labelVersion.prerelease === null) !== constraint.allowPrerelease;
  if (trusted) return { current: labelVersion, versionSource: 'label' };
  return { current: tagFallback, versionSource: tagFallback ? 'tag' : null };
}
