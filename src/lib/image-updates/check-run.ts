import type { ImageUpdateCheckRepository, ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';
import type { StackImageGroup } from './snapshot-groups';
import { checkImageUpdateWithMeta, declaredVersionFields } from './registry-client';
import type { ImageUpdateSummary } from '@/types/image-updates';

export interface ImageCheckOutcome {
  summary: ImageUpdateSummary;
  changed: boolean;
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
  beforeUpdate = false,
): Promise<ImageCheckOutcome> {
  let summary: ImageUpdateSummary;
  let etag: string | null = null;
  let digest: string | null = null;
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
    // The quick check before an update may not have read the newest tags, so it keeps what the last full check found.
    if (beforeUpdate && result.versionsUnknown && prior !== null) {
      summary = {
        ...summary,
        updateAvailable: summary.updateAvailable ?? prior.updateAvailable,
        latestMatchingTag: prior.latestMatchingTag,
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
    await repo.upsertFailure(group.host, group.stack, group.image, summary.error, now);
    return { summary, changed: false };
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
      manifestDigest: digest,
      checkedAt: now,
    });
  }
  const changed = prior !== null
    && (prior.updateAvailable !== summary.updateAvailable
      || prior.latestMatchingTag !== summary.latestMatchingTag
      || prior.latestOverallTag !== summary.latestOverallTag);
  return { summary, changed };
}
