import type { ImageUpdateCheckRepository, ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';
import type { StackImageGroup } from './snapshot-groups';
import { checkImageUpdateWithMeta, declaredVersionFields } from './registry-client';
import type { ImageUpdateSummary } from '@/types/image-updates';

export interface ImageCheckOutcome {
  summary: ImageUpdateSummary;
  changed: boolean;
  /** Set when the registry refused and nothing was stored: how long to wait before asking again. */
  askAgainAfterMs?: number;
  /** The registry refused, and the failure was stored. */
  refused?: boolean;
}

export interface ImageCheckOptions {
  /** The quick check that Update images waits for, which reads only the start of a long tag list. */
  beforeUpdate?: boolean;
  /** How long the caller waits for a registry that refuses. A longer refusal is stored as a failed check. */
  waitsUpToMs?: number;
}

/**
 * Check one image against its registry and persist the verdict, mirroring the
 * scheduled refresher so manual and automatic checks produce identical rows:
 * a registry failure keeps the last good data and moves only the error
 * columns, while a DB write failure propagates to the caller. An image that
 * did not come from a registry keeps no row, which would outlive a later pull.
 */
export async function checkAndPersistImage(
  group: StackImageGroup,
  prior: ImageUpdateCheckRow | null,
  repo: ImageUpdateCheckRepository,
  now: Date,
  { beforeUpdate = false, waitsUpToMs = 0 }: ImageCheckOptions = {},
): Promise<ImageCheckOutcome> {
  let summary: ImageUpdateSummary;
  let etag: string | null = null;
  let digest: string | null = null;
  let refusedForMs: number | undefined;
  try {
    const result = await checkImageUpdateWithMeta(
      group.image,
      group.labels,
      group.imageDigest,
      prior?.etag ?? null,
      prior?.manifestDigest ?? null,
      beforeUpdate,
    );
    summary = result.summary;
    refusedForMs = result.refusedForMs;
    // The versions that the last full check found still exist, so a check that stopped early keeps them. A list that is
    // too long for the full check never gets a better answer, so its versions are cleared instead of growing old.
    if (prior !== null && (result.versionsUnknown === 'broke-off' || (beforeUpdate && result.versionsUnknown))) {
      const updateAvailable = summary.updateAvailable ?? prior.updateAvailable;
      summary = {
        ...summary,
        updateAvailable,
        // When the tag has moved since, the stored version is the one that already runs.
        latestMatchingTag: updateAvailable === prior.updateAvailable ? prior.latestMatchingTag : null,
        latestOverallTag: prior.latestOverallTag,
      };
    }
    etag = result.etag;
    digest = result.digest;
  } catch (err) {
    // The registry call itself threw (it normally catches internally); keep
    // the declared-version data so the panel's Current badge survives.
    const declared = declaredVersionFields(group.image, group.labels);
    summary = {
      image: group.image,
      currentTag: null,
      latestMatchingTag: null,
      latestOverallTag: null,
      updateAvailable: null,
      sourceRepo: null,
      currentVersion: declared.currentVersion,
      versionSource: declared.versionSource,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (summary.error !== null) {
    if (refusedForMs !== undefined && refusedForMs <= waitsUpToMs) return { summary, changed: false, askAgainAfterMs: refusedForMs };
    await repo.upsertFailure(group.host, group.stack, group.image, summary.error, now);
    return { summary, changed: false, refused: refusedForMs !== undefined };
  }
  if (summary.notFromRegistry) {
    await repo.delete(group.host, group.stack, group.image);
  } else {
    await repo.upsertSuccess({
      host: group.host,
      stack: group.stack,
      image: group.image,
      currentTag: summary.currentTag,
      latestMatchingTag: summary.latestMatchingTag,
      latestOverallTag: summary.latestOverallTag,
      updateAvailable: summary.updateAvailable,
      sourceRepo: summary.sourceRepo,
      etag,
      manifestDigest: group.imageDigest ?? digest,
      checkedAt: now,
    });
  }
  const changed = prior !== null
    && (prior.error !== null
      || prior.updateAvailable !== summary.updateAvailable
      || prior.latestMatchingTag !== summary.latestMatchingTag
      || prior.latestOverallTag !== summary.latestOverallTag);
  return { summary, changed };
}
