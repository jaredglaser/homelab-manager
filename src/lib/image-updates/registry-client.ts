import { NOT_FROM_REGISTRY } from '@homelab-manager/agent/types/protocol';
import { parseImageRef } from './image-ref';
import {
  compareVersions,
  constraintFromTag,
  matchesConstraint,
  newestVersionLike,
  normalizeVersion,
  resolveRunningVersion,
} from './version';
import type { ParsedVersionTag } from './version';
import { BoundedCache } from '@/lib/bounded-cache';
import { serverEnv } from '@/lib/config/env';
import type { ImageUpdateSummary } from '@/types/image-updates';

const REQUEST_TIMEOUT_MS = 10_000;
const TAG_LIST_BUDGET_MS = 15_000;
const DOCKER_HUB_MAX_PAGES = 10;
// Immich's 36 pages take about 4 seconds. The 240 of its machine learning image would take half a minute.
const TAG_LIST_MAX_PAGES = 60;
const TAG_LIST_MAX_PAGES_BEFORE_UPDATE = 10;
const TAG_LIST_PAGE_SIZE = 1000;
const MAX_RETRIES_PER_TAG_LIST = 3;
const RETRY_DELAY_MS = 1_000;
const PAUSE_WITHOUT_A_STATED_TIME_MS = 60_000;
const DOCKER_HUB_API = 'https://hub.docker.com/v2';
const DOCKER_HUB_HOST = 'hub.docker.com';
const DOCKER_HUB_REGISTRY = 'https://registry-1.docker.io';

export class RegistryCheckError extends Error {}

/** The registry answered 404. A private image gets the same answer, and a host that is logged in can still pull it. */
export class ImageNotFoundError extends RegistryCheckError {}

/** The registry answered 429, and would refuse another request before retryAfterMs has passed. */
export class RegistryRefusedError extends RegistryCheckError {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
  }
}

/** Registries state the end of a limit as seconds from now, as seconds since 1970 or as a date. */
function statedPauseMs(headers: Headers): number {
  // The registry's own clock, so that a wrong clock on this machine does not change the pause.
  const now = Date.parse(headers.get('date') ?? '') || Date.now();
  for (const name of ['retry-after', 'x-ratelimit-reset']) {
    const value = headers.get(name);
    if (value === null) continue;
    const seconds = Number(value);
    let pauseMs = seconds * 1000;
    if (Number.isNaN(seconds)) pauseMs = Date.parse(value) - now;
    else if (seconds > 1_000_000_000) pauseMs -= now;
    // One second more, because these times are rounded to seconds.
    if (pauseMs > 0) return pauseMs + 1000;
  }
  return PAUSE_WITHOUT_A_STATED_TIME_MS;
}

function requestFailedError(response: Response, message: string): RegistryCheckError {
  return response.status === 429
    ? new RegistryRefusedError(message, statedPauseMs(response.headers))
    : new RegistryCheckError(message);
}

const DEFAULT_ALLOWED_REGISTRIES = new Set([
  'docker.io',
  'ghcr.io',
  'quay.io',
  'gcr.io',
  'registry.k8s.io',
  'lscr.io',
]);

const EXTRA_REGISTRIES = new Set(serverEnv.IMAGE_UPDATE_EXTRA_REGISTRIES);

export function isRegistryAllowed(registry: string, extraRegistries: ReadonlySet<string> = EXTRA_REGISTRIES): boolean {
  const host = registry.toLowerCase();
  return DEFAULT_ALLOWED_REGISTRIES.has(host) || extraRegistries.has(host);
}

interface RegistryEndpoints {
  base: string;
  /** Docker Hub tags live on the Hub API, not the registry v2 API. */
  hubRepo?: boolean;
}

function registryEndpoints(registry: string): RegistryEndpoints {
  if (registry === 'docker.io') return { base: DOCKER_HUB_API, hubRepo: true };
  return { base: 'https://' + registry };
}

interface TokenCacheEntry {
  token: string;
  expiresAt: number;
}

const tokenCache = new BoundedCache<TokenCacheEntry>(300);

// The realm pin rejects hosts outside the fetch base plus these delegations
// (Docker Hub issues tokens from auth.docker.io, lscr.io from ghcr.io).
const DELEGATED_TOKEN_HOSTS = new Map<string, Set<string>>([
  ['registry-1.docker.io', new Set(['auth.docker.io'])],
  ['lscr.io', new Set(['ghcr.io'])],
]);

async function getPullToken(registry: string, repo: string, base: string): Promise<string | null> {
  const cacheKey = registry + '|' + repo;
  const cached = tokenCache.get(cacheKey);
  // A token inside its final 30 seconds can 401 transiently, so refetch it.
  if (cached && cached.expiresAt > Date.now() + 30_000) return cached.token;

  const probe = await fetch(base + '/v2/', { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (probe.ok) return null;
  const authHeader = probe.headers.get('www-authenticate') ?? '';
  const realm = /realm="([^"]+)"/.exec(authHeader)?.[1];
  if (probe.status !== 401 || !realm) {
    throw requestFailedError(
      probe,
      'Registry ' + registry + ' does not allow anonymous tag access, so its update state cannot be checked.',
    );
  }
  const service = /service="([^"]+)"/.exec(authHeader)?.[1];
  const scope = 'repository:' + repo + ':pull';
  const realmUrl = new URL(realm);
  const baseHost = new URL(base).host;
  const delegated = DELEGATED_TOKEN_HOSTS.get(baseHost);
  if (realmUrl.protocol !== 'https:' || (realmUrl.host !== baseHost && !delegated?.has(realmUrl.host))) {
    throw new RegistryCheckError(
      'Registry ' + registry + ' pointed its token endpoint at an unexpected host, so the update check stopped for safety.',
    );
  }
  const tokenUrl = realmUrl;
  if (service) tokenUrl.searchParams.set('service', service);
  tokenUrl.searchParams.set('scope', scope);
  const tokenResponse = await fetch(tokenUrl, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (saysUnknownImage(tokenResponse)) throw unknownImageError(tokenResponse, 'Registry ' + registry, repo);
  if (!tokenResponse.ok) {
    console.error('[image-updates] registry ' + registry + ' token endpoint returned ' + tokenResponse.status);
    throw requestFailedError(
      tokenResponse,
      'Registry ' + registry + ' failed to issue a read token, so its update state cannot be checked.',
    );
  }
  const body = (await tokenResponse.json()) as { token?: string; access_token?: string; expires_in?: number };
  const token = body.token ?? body.access_token;
  if (!token) {
    throw new RegistryCheckError(
      'Registry ' + registry + ' did not return a usable read token, so its update state cannot be checked.',
    );
  }
  // A numeric expires_in is authoritative for opaque tokens the JWT decode cannot read.
  const declared = typeof body.expires_in === 'number' && body.expires_in > 0
    ? Date.now() + body.expires_in * 1000
    : null;
  const exp = decodeJwtExp(token);
  const expiresAt = declared ?? exp ?? Date.now() + 5 * 60_000;
  tokenCache.set(cacheKey, { token, expiresAt }, expiresAt - Date.now());
  return token;
}

function decodeJwtExp(token: string): number | null {
  const payload = token.split('.')[1];
  if (!payload) return null;
  try {
    const decoded = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
    return typeof decoded.exp === 'number' ? decoded.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** Docker Hub answers 401 and ghcr.io 403 for an image that does not exist, the same as for a private one. */
const saysUnknownImage = (response: Response) => [401, 403, 404].includes(response.status);

function unknownImageError(response: Response, registryName: string, image: string): RegistryCheckError {
  const ErrorClass = response.status === 404 ? ImageNotFoundError : RegistryCheckError;
  return new ErrorClass(
    registryName + ' has no public image ' + image + ', so its update state cannot be checked. Check the image name in the compose file.',
  );
}

interface TagPage {
  results?: Array<{ name?: string; digest?: string }>;
  next?: string | null;
}

function budgetRemaining(deadline: number, registry: string): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new RegistryCheckError(
      'Listing tags from ' + registry + ' took too long, so the update state could not be checked.',
    );
  }
  return remaining;
}

function budgetedFetch(url: string, init: RequestInit, deadline: number, registry: string): Promise<Response> {
  const remaining = budgetRemaining(deadline, registry);
  return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(remaining) });
}

interface TagListEnd {
  /** Newer tags than the listed ones may exist unless this is 'end'. */
  ending: 'end' | 'too-long' | 'broke-off';
  /** Set when the list broke off because the registry refused a page. */
  refusal?: RegistryRefusedError;
}

/**
 * Reads a tag list page by page. Only the first page has to work. A list that breaks off later, or is longer than
 * maxPages, says so.
 */
async function readTagPages(
  firstUrl: string,
  maxPages: number,
  readPage: (url: string) => Promise<string | null>,
): Promise<TagListEnd> {
  let url: string | null = firstUrl;
  for (let page = 0; page < maxPages && url; page++) {
    try {
      url = await readPage(url);
    } catch (err) {
      if (page === 0) throw err;
      console.error('[image-updates] a tag list broke off after ' + page + ' pages:', err instanceof Error ? err.message : err);
      return err instanceof RegistryRefusedError ? { ending: 'broke-off', refusal: err } : { ending: 'broke-off' };
    }
  }
  return { ending: url === null ? 'end' : 'too-long' };
}

async function fetchDockerHubTags(repo: string, deadline: number): Promise<RegistryTags> {
  const digests = new Map<string, string | undefined>();
  const firstUrl = DOCKER_HUB_API + '/repositories/' + repo + '/tags?page_size=100';
  const end = await readTagPages(firstUrl, DOCKER_HUB_MAX_PAGES, async (url) => {
    const response = await budgetedFetch(url, {}, deadline, 'docker.io');
    if (saysUnknownImage(response)) throw unknownImageError(response, 'Docker Hub', repo);
    if (!response.ok) {
      console.error('[image-updates] Docker Hub returned ' + response.status + ' for ' + repo + ' tags');
      throw requestFailedError(
        response,
        "Docker Hub failed to list tags for " + repo + ", so this image's update state cannot be checked.",
      );
    }
    const body = (await response.json()) as TagPage;
    for (const result of body.results ?? []) {
      if (result.name) digests.set(result.name, result.digest);
    }
    const next = body.next ?? null;
    if (next && new URL(next).host !== DOCKER_HUB_HOST) {
      throw new RegistryCheckError('Docker Hub sent the next page from a different host, so the tag list stopped early.');
    }
    return next;
  });
  const tags = [...digests.keys()];
  const latestDigest = digests.get('latest');
  return {
    tags,
    sameAsLatest: latestDigest ? tags.filter((tag) => digests.get(tag) === latestDigest) : [],
    // Docker Hub sends the newest tags first, so its first 1000 hold every newer version.
    ...(end.ending === 'too-long' ? { ending: 'end' } : end),
  };
}

function nextLink(header: string | null, registry: string, baseHost: string): string | null {
  if (!header) return null;
  // The bare-URL fallback is only for headers carrying no rel attribute at
  // all, rel="prev" and rel="last" must not be read as a next page.
  const match = header.includes('rel=')
    ? /<([^>]+)>\s*;\s*rel="next"/.exec(header)
    : /<([^>]+)>/.exec(header);
  if (!match) return null;
  const next = new URL(match[1], 'https://' + baseHost);
  if (next.host !== baseHost) {
    throw new RegistryCheckError(
      'Registry ' + registry + ' sent the next page from a different host, so the tag list stopped early.',
    );
  }
  return next.toString();
}

async function fetchV2Tags(registry: string, repo: string, base: string, deadline: number, maxPages: number): Promise<RegistryTags> {
  budgetRemaining(deadline, registry);
  const token = await getPullToken(registry, repo, base);
  const tags: string[] = [];
  const baseHost = new URL(base).host;
  const firstUrl = base + '/v2/' + repo + '/tags/list?n=' + TAG_LIST_PAGE_SIZE;
  let retriesLeft = MAX_RETRIES_PER_TAG_LIST;
  const end = await readTagPages(firstUrl, maxPages, async (url) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    let response = await budgetedFetch(url, { headers }, deadline, registry);
    // ghcr.io refuses single pages of a long list when it is busy, and answers the same request a second later.
    while (response.status === 429 && retriesLeft > 0) {
      retriesLeft--;
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      response = await budgetedFetch(url, { headers }, deadline, registry);
    }
    if (saysUnknownImage(response)) throw unknownImageError(response, 'Registry ' + registry, repo);
    if (!response.ok) {
      console.error('[image-updates] registry ' + registry + ' returned ' + response.status + ' for ' + repo + ' tags');
      throw requestFailedError(
        response,
        "Registry " + registry + " failed to list tags for " + repo + ", so this image's update state cannot be checked.",
      );
    }
    const body = (await response.json()) as { tags?: string[] | null };
    for (const tag of body.tags ?? []) tags.push(tag);
    return nextLink(response.headers.get('link'), registry, baseHost);
  });
  // ghcr.io sends the oldest tags first, so a list that is cut short lacks the newest versions.
  return { tags, sameAsLatest: [], ...end };
}

export interface TagListOptions {
  deadline?: number;
  /** Not for Docker Hub, which sends the newest tags first and is always read for 10 pages. */
  maxPages?: number;
}

export interface RegistryTags extends TagListEnd {
  tags: string[];
  /** The tags that point to the same image as `latest`. Empty for registries other than Docker Hub, whose lists hold no digests. */
  sameAsLatest: string[];
}

/** List the tags of a repository. Throws when the registry does not know the repository. */
export async function listRegistryTags(
  registry: string,
  repo: string,
  options: TagListOptions = {},
): Promise<RegistryTags> {
  const endpoints = registryEndpoints(registry);
  const deadline = options.deadline ?? Date.now() + TAG_LIST_BUDGET_MS;
  return endpoints.hubRepo ? fetchDockerHubTags(repo, deadline) : fetchV2Tags(registry, repo, endpoints.base, deadline, options.maxPages ?? TAG_LIST_MAX_PAGES);
}

export interface RemoteManifestCheck {
  digest: string | null;
  etag: string | null;
  notModified: boolean;
}

/**
 * Current manifest state a registry serves for one tag, from a conditional
 * HEAD request. digest comes from the Docker-Content-Digest header. Throws when
 * the registry does not know the tag. This is what a floating tag (`latest`) is
 * compared against: a digest mismatch means the tag moved since the local
 * image was pulled. When ifNoneMatch carries the ETag from a previous check,
 * a 304 means the manifest is unchanged and no digest is returned.
 */
export async function checkRemoteManifest(
  registry: string,
  repo: string,
  tag: string,
  ifNoneMatch: string | null = null,
): Promise<RemoteManifestCheck> {
  const endpoints = registryEndpoints(registry);
  if (endpoints.hubRepo) {
    // Hub's API has no manifest HEAD. The registry endpoint serves it with the same token flow.
    return headManifest(registry, DOCKER_HUB_REGISTRY, repo, tag, ifNoneMatch);
  }
  return headManifest(registry, endpoints.base, repo, tag, ifNoneMatch);
}

async function headManifest(
  registry: string,
  base: string,
  repo: string,
  tag: string,
  ifNoneMatch: string | null,
): Promise<RemoteManifestCheck> {
  const token = await getPullToken(registry, repo, base);
  const headers: Record<string, string> = { Accept: MANIFEST_ACCEPT_HEADER };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
  const response = await fetch(base + '/v2/' + repo + '/manifests/' + encodeURIComponent(tag), {
    method: 'HEAD',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 304) return { digest: null, etag: ifNoneMatch, notModified: true };
  if (saysUnknownImage(response)) throw unknownImageError(response, 'Registry ' + registry, repo + ':' + tag);
  if (!response.ok) {
    console.error('[image-updates] registry ' + registry + ' returned ' + response.status + ' for ' + repo + ':' + tag);
    throw requestFailedError(
      response,
      'Registry ' + registry + ' failed to read the digest for ' + repo + ':' + tag + ', so the update state is unknown.',
    );
  }
  return {
    digest: response.headers.get('docker-content-digest'),
    etag: response.headers.get('etag'),
    notModified: false,
  };
}

const MANIFEST_ACCEPT_HEADER = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

export interface ImageUpdateCheckMeta {
  summary: ImageUpdateSummary;
  /** ETag from the registry manifest check, for the next conditional request. Versioned-tag checks never touch manifests. */
  etag: string | null;
  /** The manifest digest the etag was returned for; null whenever etag is null. The pair is atomic. */
  digest: string | null;
  /** Set when the tag list was too long or broke off. updateAvailable then comes from the digest, and no version is named. */
  versionsUnknown?: 'too-long' | 'broke-off';
  /** Set when the registry refused a request, and for how long it will refuse more. The summary then holds what was known without that answer. */
  refusedForMs?: number;
}

/** Running version from the OCI version label, leading `v` stripped for display. null when the image declares none. */
export function currentVersionFromLabels(labels: Record<string, string>): string | null {
  const version = labels['org.opencontainers.image.version'];
  if (!version) return null;
  return version.replace(/^v(?=\d)/i, '');
}

/**
 * Declared-version fields for a summary, derived without any registry call:
 * the OCI version label plus where the compared version came from. Used by
 * every path that builds a summary from persisted rows or a failed check, so
 * the derived fields agree with the live check's verdict inputs.
 */
export function declaredVersionFields(image: string, labels: Record<string, string>): {
  currentVersion: string | null;
  versionSource: 'label' | 'tag' | null;
} {
  const currentVersion = currentVersionFromLabels(labels);
  try {
    const ref = parseImageRef(image);
    const tag = ref.tag;
    const constraint = tag ? constraintFromTag(tag) : null;
    if (!constraint || !tag) return { currentVersion, versionSource: null };
    const { versionSource } = resolveRunningVersion(
      constraint,
      normalizeVersion(currentVersion ?? ''),
      normalizeVersion(tag),
    );
    return { currentVersion, versionSource };
  } catch {
    return { currentVersion, versionSource: null };
  }
}

function failedCheck(base: ImageUpdateSummary, err: unknown): ImageUpdateCheckMeta {
  const failed = { summary: { ...base, error: err instanceof Error ? err.message : String(err) }, etag: null, digest: null };
  if (err instanceof ImageNotFoundError) return { ...failed, summary: { ...failed.summary, imageNotFound: true } };
  return err instanceof RegistryRefusedError ? { ...failed, refusedForMs: err.retryAfterMs } : failed;
}

export async function checkImageUpdateWithMeta(
  image: string,
  labels: Record<string, string>,
  imageDigest: string | null = null,
  storedEtag: string | null = null,
  storedDigest: string | null = null,
  beforeUpdate = false,
): Promise<ImageUpdateCheckMeta> {
  const base: ImageUpdateSummary = {
    image,
    currentTag: null,
    latestMatchingTag: null,
    latestOverallTag: null,
    updateAvailable: null,
    sourceRepo: sourceRepoFromLabels(labels),
    currentVersion: currentVersionFromLabels(labels),
    error: null,
  };

  let ref;
  try {
    ref = parseImageRef(image);
  } catch (err) {
    return { summary: { ...base, error: err instanceof Error ? err.message : String(err) }, etag: null, digest: null };
  }
  base.currentTag = ref.tag;
  if (imageDigest === NOT_FROM_REGISTRY) return { summary: { ...base, notFromRegistry: true }, etag: null, digest: null };
  if (!ref.tag) return { summary: base, etag: null, digest: null };

  if (!isRegistryAllowed(ref.registry)) {
    return {
      summary: {
        ...base,
        error:
          'Registry ' + ref.registry + ' is not on the allowed registries list. ' +
          'Add it to IMAGE_UPDATE_EXTRA_REGISTRIES to check updates for its images.',
      },
      etag: null,
      digest: null,
    };
  }

  const constraint = constraintFromTag(ref.tag);
  if (!constraint) {
    // Floating tag: the tag itself is the update channel, so an update is a
    // moved manifest digest, not a newer version number. Without the local
    // digest (failed inspect, or pre-039 inventory row) the check is
    // inconclusive rather than "up to date".
    if (!imageDigest) {
      // The pair is atomic: an etag without the digest it vouched for (a row
      // migrated by 043) is unusable and is dropped rather than re-persisted.
      const pairUsable = storedEtag !== null && storedDigest !== null;
      return { summary: base, etag: pairUsable ? storedEtag : null, digest: pairUsable ? storedDigest : null };
    }
    // The stored etag only vouches for the manifest it was returned for; when
    // the containers have since moved to a different digest (recreate, pull,
    // downgrade under the same tag), a 304 would wrongly report "no update".
    const etagUsable = storedEtag !== null && storedDigest !== null && storedDigest === imageDigest;
    try {
      const remote = await checkRemoteManifest(ref.registry, ref.repo, ref.tag, etagUsable ? storedEtag : null);
      if (remote.notModified) {
        return { summary: { ...base, updateAvailable: false }, etag: storedEtag, digest: storedDigest };
      }
      const updateAvailable = remote.digest ? remote.digest !== imageDigest : null;
      // The pair is atomic: a registry that sends a digest without an ETag (or
      // vice versa) gives us nothing the next conditional request can use.
      const pairStorable = updateAvailable === false && remote.etag !== null && remote.digest !== null;
      return {
        summary: { ...base, updateAvailable },
        etag: pairStorable ? remote.etag : null,
        digest: pairStorable ? remote.digest : null,
      };
    } catch (err) {
      return failedCheck(base, err);
    }
  }

  let tags: string[];
  let sameAsLatest: string[];
  let ending: TagListEnd['ending'];
  let refusedForMs: number | undefined;
  try {
    const options = beforeUpdate ? { maxPages: TAG_LIST_MAX_PAGES_BEFORE_UPDATE } : {};
    const list = await listRegistryTags(ref.registry, ref.repo, options);
    ({ tags, sameAsLatest, ending } = list);
    refusedForMs = list.refusal?.retryAfterMs;
  } catch (err) {
    return failedCheck(base, err);
  }

  let latestMatching: ParsedVersionTag | null = null;
  const parseVersions = (names: string[]) => names.map(normalizeVersion).filter((version) => version !== null);
  const versions = parseVersions(tags);
  for (const candidate of versions) {
    if (matchesConstraint(candidate, constraint) && (!latestMatching || compareVersions(candidate, latestMatching) > 0)) latestMatching = candidate;
  }

  // A constraint tag like `2-alpine` parses as 2.0.0, so tag-order comparison
  // alone flags the version the container already runs. The image's declared
  // version is used when it agrees with the axes the tag pins; otherwise the
  // tag guess stands and versionSource records the uncertainty.
  const running = normalizeVersion(ref.tag);
  const { current, versionSource } = resolveRunningVersion(
    constraint,
    normalizeVersion(currentVersionFromLabels(labels) ?? ''),
    running,
  );
  if (!current || !running) return { summary: base, etag: null, digest: null };
  // No tag matching the constraint means there is nothing to update to, not
  // that the check is inconclusive.
  let updateAvailable = latestMatching ? compareVersions(latestMatching, current) > 0 : false;

  // A tag like `1.27-alpine` reads as 1.27.0 when the image does not declare its version, so 1.27.5 looks newer
  // even right after it was installed. The digest shows whether the container runs what the tag stands for now.
  const mayBeInstalled = updateAvailable && versionSource === 'tag' && imageDigest !== null;
  // A tag missing from the list may still exist, because Docker Hub's list leaves out old tags. The registry knows.
  let remoteDigest: string | null = null;
  if (!ref.digest && (mayBeInstalled || ending !== 'end' || !tags.includes(ref.tag))) {
    try {
      remoteDigest = (await checkRemoteManifest(ref.registry, ref.repo, ref.tag)).digest;
    } catch (err) {
      if (err instanceof ImageNotFoundError) return failedCheck(base, err);
      if (err instanceof RegistryRefusedError) refusedForMs = err.retryAfterMs;
      console.error('[image-updates] could not compare ' + image + ' by digest:', err);
    }
  }
  if (ending !== 'end') {
    const moved = remoteDigest !== null && imageDigest !== null ? remoteDigest !== imageDigest : null;
    return { summary: { ...base, updateAvailable: moved, versionSource }, etag: null, digest: null, versionsUnknown: ending, refusedForMs };
  }
  if (mayBeInstalled && remoteDigest === imageDigest) updateAvailable = false;

  return {
    summary: {
      ...base,
      latestMatchingTag: latestMatching?.raw ?? null,
      latestOverallTag: newestVersionLike(running, versions, parseVersions(sameAsLatest))?.raw ?? null,
      updateAvailable,
      versionSource,
    },
    etag: null,
    digest: null,
    refusedForMs,
  };
}

export async function checkImageUpdate(
  image: string,
  labels: Record<string, string>,
  imageDigest: string | null = null,
): Promise<ImageUpdateSummary> {
  return (await checkImageUpdateWithMeta(image, labels, imageDigest)).summary;
}

/** GitHub `owner/repo` from the OCI source label, github.com only. */
export function sourceRepoFromLabels(labels: Record<string, string>): string | null {
  const source = labels['org.opencontainers.image.source'];
  if (!source) return null;
  return parseRepoUrl(source)?.repo ?? null;
}

/** Container label that overrides where release notes are fetched from. Value is a full repository URL. */
export const RELEASE_REPO_LABEL = 'homelab-manager.release-repo';

/** Hosts whose release API the changelog can read. A second provider means adding its host and path grammar here. */
const SUPPORTED_RELEASE_HOSTS = new Set(['github.com']);

function parseRepoUrl(value: string): { host: string; repo: string | null } | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const repo = SUPPORTED_RELEASE_HOSTS.has(url.host) && segments.length >= 2
    ? segments[0] + '/' + segments[1].replace(/\.git$/, '')
    : null;
  return { host: url.host, repo };
}

export type ReleaseRepoResolution =
  | { kind: 'resolved'; repo: string; from: 'override' | 'source' }
  | { kind: 'unsupported-host'; host: string; from: 'override' | 'source' }
  | { kind: 'invalid-url'; raw: string; from: 'override' | 'source' }
  | { kind: 'missing' };

/**
 * Where release notes come from, preferring the override label. A broken
 * override reports its own failure rather than falling back to the source
 * label, so the operator sees the fix for the value they set.
 */
export function resolveReleaseRepo(labels: Record<string, string>): ReleaseRepoResolution {
  const override = labels[RELEASE_REPO_LABEL];
  if (override) {
    const parsed = parseRepoUrl(override);
    if (parsed === null) return { kind: 'invalid-url', raw: override, from: 'override' };
    if (parsed.repo === null) {
      return SUPPORTED_RELEASE_HOSTS.has(parsed.host)
        ? { kind: 'invalid-url', raw: override, from: 'override' }
        : { kind: 'unsupported-host', host: parsed.host, from: 'override' };
    }
    return { kind: 'resolved', repo: parsed.repo, from: 'override' };
  }
  const source = labels['org.opencontainers.image.source'];
  if (source) {
    const parsed = parseRepoUrl(source);
    if (parsed?.repo) return { kind: 'resolved', repo: parsed.repo, from: 'source' };
    if (parsed && !SUPPORTED_RELEASE_HOSTS.has(parsed.host)) {
      return { kind: 'unsupported-host', host: parsed.host, from: 'source' };
    }
  }
  return { kind: 'missing' };
}