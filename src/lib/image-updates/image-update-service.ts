import type { DockerContainerEventRow, DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
import { NOT_FROM_REGISTRY } from '@homelab-manager/agent/types/protocol';
import { BoundedCache } from '@/lib/bounded-cache';
import type { ImageChangelog, ImageUpdateSummary } from '@/types/image-updates';
import { checkImageUpdateWithMeta, declaredVersionFields, RELEASE_REPO_LABEL, resolveReleaseRepo } from './registry-client';
import { fetchGitHubReleases } from './github-releases';
import { groupStackContainersByImage, type StackImageGroup } from './snapshot-groups';
import { DEFAULT_REFRESH_INTERVAL_MS } from '@/lib/config/env';
import { loadImageUpdateRefresherConfig, staleThresholdMs } from './refresher-config';
import type { ImageUpdateCheckRepository, ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';

const CHANGELOG_CACHE_TTL_MS = 60 * 60_000;
const CACHE_MAX_ENTRIES = 300;
const RETRY_FAILED_CHECK_AFTER_MS = 60_000;

const changelogCache = new BoundedCache<ImageChangelog>(CACHE_MAX_ENTRIES);

export async function loadStackContainers(stack: string, host: string): Promise<DockerContainerEventUpsertRow[]> {
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  const config = loadDatabaseConfig();
  const client = await databaseConnectionManager.getClient(config);
  const repo = new DockerContainerEventRepository(client.getPool());
  const rows: DockerContainerEventRow[] = await repo.getCurrentSnapshot();
  return rows.filter(
    (row): row is DockerContainerEventUpsertRow =>
      row.eventType === 'upsert' && row.host === host && row.composeProject === stack,
  );
}

export async function loadCheckRepository(): Promise<ImageUpdateCheckRepository> {
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { ImageUpdateCheckRepository } = await import(
    '@/lib/database/repositories/image-update-check-repository'
  );
  const config = loadDatabaseConfig();
  const client = await databaseConnectionManager.getClient(config);
  return new ImageUpdateCheckRepository(client.getPool());
}

function rowToSummary(row: ImageUpdateCheckRow): ImageUpdateSummary {
  return {
    image: row.image,
    currentTag: row.currentTag,
    latestMatchingTag: row.latestMatchingTag,
    latestOverallTag: row.latestOverallTag,
    updateAvailable: row.updateAvailable,
    sourceRepo: row.sourceRepo,
    error: row.error,
    checkedAt: row.checkedAt.toISOString(),
  };
}

/**
 * The stored answer is about an image the containers no longer run, for example after a `docker compose pull` on the host.
 * Older app versions stored no digest with a good answer, so nobody knows which image it was about, and it counts as another one.
 */
function checkedOtherImage(row: ImageUpdateCheckRow, group: StackImageGroup): boolean {
  if (group.imageDigest === null) return false;
  if (row.manifestDigest === null) return row.error === null;
  return row.manifestDigest !== group.imageDigest;
}

/** Each container that starts or stops makes open pages read again, so without this pause a registry that refuses requests gets a burst of them. */
function failedJustNow(row: ImageUpdateCheckRow, now: Date): boolean {
  return row.error !== null && row.lastErrorAt !== null && now.getTime() - row.lastErrorAt.getTime() < RETRY_FAILED_CHECK_AFTER_MS;
}

export async function getImageUpdateSummaries(stack: string, host: string): Promise<ImageUpdateSummary[]> {
  const containers = await loadStackContainers(stack, host);
  const groups = groupStackContainersByImage(containers);
  if (groups.length === 0) return [];

  const now = new Date();
  const checkRepo = await loadCheckRepository();
  // Persisted rows are the fast path. A read failure falls through to the live check.
  let rowsByImage = new Map<string, ImageUpdateCheckRow>();
  try {
    const rows = await checkRepo.getByStack(host, stack);
    rowsByImage = new Map(rows.map((row) => [row.image, row]));
  } catch (err) {
    console.error('[image-updates] failed to read persisted update checks, falling back to a live check:', err);
  }

  // A malformed interval fails the refresher at startup but must not take panel reads down with it.
  let intervalMs = DEFAULT_REFRESH_INTERVAL_MS;
  try {
    intervalMs = loadImageUpdateRefresherConfig().intervalMs;
  } catch {
    intervalMs = DEFAULT_REFRESH_INTERVAL_MS;
  }
  const freshCutoff = now.getTime() - staleThresholdMs({ intervalMs });
  // Per-group classification: an errored row keeps its last good tags, so it
  // stays serveable within the freshness window instead of forcing live
  // registry checks for the whole stack.
  // An image that did not come from a registry never uses its row, which may hold the check of another image with that name.
  const stillHolds = (row: ImageUpdateCheckRow, group: StackImageGroup) =>
    row.checkedAt.getTime() > freshCutoff && !checkedOtherImage(row, group);
  const serveable = (group: StackImageGroup) => {
    const row = rowsByImage.get(group.image);
    return row !== undefined && group.imageDigest !== NOT_FROM_REGISTRY && (stillHolds(row, group) || failedJustNow(row, now));
  };
  const persistedGroups = groups.filter(serveable);
  const liveGroups = groups.filter((group) => !serveable(group));

  const persistedSummaries = persistedGroups.flatMap((group) => {
    const row = rowsByImage.get(group.image);
    if (!row) return [];
    const summary = { ...rowToSummary(row), ...declaredVersionFields(group.image, group.labels) };
    return [stillHolds(row, group) ? summary : { ...summary, updateAvailable: null }];
  });

  if (liveGroups.length === 0) {
    persistedSummaries.sort((a, b) => a.image.localeCompare(b.image));
    return persistedSummaries;
  }

  const results = await Promise.all(
    liveGroups.map((group) =>
      checkImageUpdateWithMeta(
        group.image,
        group.labels,
        group.imageDigest,
        rowsByImage.get(group.image)?.etag ?? null,
        rowsByImage.get(group.image)?.manifestDigest ?? null,
      ),
    ),
  );
  const liveSummaries = results.map((result) => ({
    ...result.summary,
    checkedAt: now.toISOString(),
  }));
  const summaries = [...persistedSummaries, ...liveSummaries];
  summaries.sort((a, b) => a.image.localeCompare(b.image));

  // Write-through is best effort. A failed persist must not break the read.
  try {
    for (const [index, { summary, etag, digest }] of results.entries()) {
      if (summary.notFromRegistry) {
        await checkRepo.delete(host, stack, summary.image);
      } else if (summary.error !== null) {
        await checkRepo.upsertFailure(host, stack, summary.image, summary.error, now);
      } else {
        await checkRepo.upsertSuccess({
          host,
          stack,
          image: summary.image,
          currentTag: summary.currentTag,
          latestMatchingTag: summary.latestMatchingTag,
          latestOverallTag: summary.latestOverallTag,
          updateAvailable: summary.updateAvailable,
          sourceRepo: summary.sourceRepo,
          etag,
          manifestDigest: liveGroups[index].imageDigest ?? digest,
          checkedAt: now,
        });
      }
    }
  } catch (err) {
    console.error('[image-updates] failed to persist update checks:', err);
  }

  return summaries;
}

export async function getImageChangelog(stack: string, host: string, image: string): Promise<ImageChangelog> {
  const containers = await loadStackContainers(stack, host);
  const labels =
    containers.find((c) => c.image === image && resolveReleaseRepo(c.labels).kind !== 'missing')?.labels
    ?? containers.find((c) => c.image === image)?.labels
    ?? {};
  const resolved = resolveReleaseRepo(labels);
  // The resolved repo is part of the key: changing the override label must
  // not serve the old repo's releases from the cache.
  const cacheKey = host + '/' + stack + '|' + image + '|' + (resolved.kind === 'resolved' ? resolved.repo : '-');
  const cached = changelogCache.get(cacheKey);
  if (cached) return cached;

  const changelog: ImageChangelog = {
    image,
    sourceRepo: resolved.kind === 'resolved' ? resolved.repo : null,
    releases: [],
    error: null,
  };
  switch (resolved.kind) {
    case 'resolved': {
      try {
        changelog.releases = await fetchGitHubReleases(
          resolved.repo,
          resolved.from === 'override'
            ? 'github.com/' + resolved.repo + ' is set in the "' + RELEASE_REPO_LABEL + '" label, but GitHub has no such public repository. Check the label value.'
            : undefined,
        );
      } catch (err) {
        changelog.error = err instanceof Error ? err.message : String(err);
      }
      if (changelog.error === null && changelog.releases.length === 0) {
        changelog.emptyStateMessage = resolved.from === 'override'
          ? 'GitHub publishes no releases at github.com/' + resolved.repo + ', the repository set in the "' + RELEASE_REPO_LABEL + '" label. Check the label value.'
          : 'No releases published at github.com/' + resolved.repo + ", the repository this image's source label points to." +
            ' If releases live in another repository, add the "' + RELEASE_REPO_LABEL + ': https://github.com/owner/repo" label to the service in your compose file and recreate the stack.';
      }
      break;
    }
    case 'invalid-url':
      changelog.error =
        'The "' + RELEASE_REPO_LABEL + '" label is set to "' + resolved.raw + '", which is not a full repository URL. Use a URL like https://github.com/owner/repo.';
      break;
    case 'unsupported-host':
      changelog.error = resolved.from === 'override'
        ? 'The "' + RELEASE_REPO_LABEL + '" label points at ' + resolved.host + ', but release notes are only fetched from GitHub right now.'
        : "This image's source label points at " + resolved.host + ', but release notes are only fetched from GitHub right now.';
      break;
    case 'missing':
      changelog.error =
        'No release repository is set for this image. Add the "' + RELEASE_REPO_LABEL + ': https://github.com/owner/repo" label to the service in your compose file and recreate the stack to see its release notes.';
      break;
  }
  // Failures and empty results stay uncached: a cached error pins a rate-limit
  // outage in the dialog for the full hour, and a cached empty result would
  // keep showing fix-it instructions after the operator has already added the
  // label the message asks for.
  if (changelog.error === null && changelog.releases.length > 0) {
    changelogCache.set(cacheKey, changelog, CHANGELOG_CACHE_TTL_MS);
  }
  return changelog;
}
