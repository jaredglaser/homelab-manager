import type { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { z } from 'zod';
import { NOT_FROM_REGISTRY, type ContainerPort, type ContainerMount } from '../types/protocol';

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 32_000;

/** Docker's sentinel for an unset timestamp. Normalized to null. */
export const ZERO_TIMESTAMP = '0001-01-01T00:00:00Z';

/** States in which ExitCode is meaningful. Docker returns 0 while running, which is misleading. */
const TERMINAL_STATES = new Set(['exited', 'dead']);

/** The one-shot init the generated agent compose runs before the agent. It stays Exited, so it is not inventory. */
export const AGENT_INIT_ROLE = 'agent-init';

function isHiddenContainer(labels: Record<string, string> | undefined): boolean {
  return labels?.['hlm.role'] === AGENT_INIT_ROLE;
}

/** Actions that trigger state updates. */
const RELEVANT_ACTIONS = new Set(['start', 'stop', 'die', 'restart', 'create', 'destroy', 'pause', 'unpause', 'rename']);

/** Minimal shape stored in the in-memory map. Avoids force-casting to the full Dockerode.ContainerInfo. */
export interface MinimalContainerInfo {
  Id: string;
  Names: string[];
  State: string;
  Image: string;
  ImageID: string;
  imageDigest: string | null;
  Labels: Record<string, string>;
  StartedAt: string | null;
  FinishedAt: string | null;
  ExitCode: number | null;
  Ports: ContainerPort[];
  Mounts: ContainerMount[];
}

export const zImageOrigin = z.object({
  RepoDigests: z.array(z.string()).nullish(),
  Descriptor: z.unknown().optional(),
  Identity: z.object({ Build: z.array(z.unknown()).nullish(), Pull: z.array(z.object({ Repository: z.string().optional() })).nullish() }).nullish(),
});
type ImageOrigin = z.infer<typeof zImageOrigin>;

/** The repository of an image name, spelled as in Docker's `Identity`: `redis:7` is `docker.io/library/redis`, and a registry's port is left out. */
function repositoryOf(image: string): string {
  const name = image.replace(/@.*$/, '').replace(/:[^:/]+$/, '');
  const slash = name.indexOf('/');
  const first = name.slice(0, Math.max(slash, 0));
  const hasRegistry = /[.:]/.test(first) || first === 'localhost';
  const registry = hasRegistry ? first.replace(/:\d+$/, '').replace(/^index\.docker\.io$/, 'docker.io') : 'docker.io';
  const path = hasRegistry ? name.slice(slash + 1) : name;
  return registry === 'docker.io' && !path.includes('/') ? `docker.io/library/${path}` : `${registry}/${path}`;
}

/**
 * Whether `image`, the name a container or compose file uses, was never pulled or pushed under that name. An image
 * built as `redis:7` and pushed as `backup/redis` still counts, because a pull of `redis:7` would replace it.
 */
export function isNotFromRegistry(image: string, { RepoDigests, Descriptor, Identity }: ImageOrigin): boolean {
  const repository = repositoryOf(image);
  if (Identity) return !!Identity.Build?.length && !Identity.Pull?.some((pull) => pull.Repository === repository);
  // Without the `Descriptor` check, a pulled image whose tag moved on in the containerd store of Docker 28 and 29.1 would count too.
  return !Descriptor && !!RepoDigests && !RepoDigests.some((repoDigest) => repositoryOf(repoDigest) === repository);
}

/**
 * RepoDigests lives on the image inspect, not the container inspect, so each
 * container event would otherwise cost an extra Docker call. The cache is keyed
 * by the image ID (immutable per pull), never by the tag ref alone: a re-pulled
 * `latest` keeps its ref while the digest changes. The name is part of the key
 * because one image can come from a registry under one name and not under
 * another. A failed inspect is not cached so the next event retries.
 */
const imageDigestCache = new Map<string, { imageId: string; image: string; digest: string | null }>();
let pullsAndPushes = 0;

const digestKey = (imageId: string, image: string) => `${imageId} ${image}`;

async function readImageDigest(docker: Dockerode, imageId: string, image: string): Promise<string | null> {
  const inspectData: ImageOrigin = await docker.getImage(imageId).inspect();
  if (isNotFromRegistry(image, inspectData)) return NOT_FROM_REGISTRY;
  // Docker's older image store can hold a different digest for each repository of one image.
  const repository = repositoryOf(image);
  const repoDigest = inspectData.RepoDigests?.find((entry) => repositoryOf(entry) === repository) ?? inspectData.RepoDigests?.[0];
  return repoDigest ? repoDigest.slice(repoDigest.indexOf('@') + 1) || null : null;
}

export async function resolveImageDigest(docker: Dockerode, imageId: string, image: string): Promise<string | null> {
  const key = digestKey(imageId, image);
  const cached = imageDigestCache.get(key);
  if (cached) return cached.digest;
  const seen = pullsAndPushes;
  try {
    const digest = await readImageDigest(docker, imageId, image);
    // Docker may have answered before the pull or push that came in meanwhile.
    if (seen !== pullsAndPushes) return await resolveImageDigest(docker, imageId, image);
    // A pull or push during a lost connection sends no event. A read that began after it may have found the digest already.
    const known = imageDigestCache.get(key)?.digest;
    if (known) return known;
    imageDigestCache.set(key, { imageId, image, digest });
    return digest;
  } catch (err) {
    logImageInspectFailure(imageId, err);
    return null;
  }
}

function logImageInspectFailure(imageRef: string, err: unknown): void {
  console.error(`[DockerEventsBroadcaster] Image inspect failed for ${imageRef}:`, err instanceof Error ? err.message : String(err));
}

function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'statusCode' in err && err.statusCode === 404;
}

function normalizeTimestamp(value: string | null | undefined): string | null {
  if (!value || value === ZERO_TIMESTAMP) return null;
  return value;
}

function normalizeExitCode(state: string, exitCode: number | null | undefined): number | null {
  if (!TERMINAL_STATES.has(state)) return null;
  return typeof exitCode === 'number' ? exitCode : null;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function comparePorts(a: ContainerPort, b: ContainerPort): number {
  if (a.containerPort !== b.containerPort) return a.containerPort - b.containerPort;
  if (a.protocol !== b.protocol) return compareStrings(a.protocol, b.protocol);
  const aHostIp = a.hostIp ?? '';
  const bHostIp = b.hostIp ?? '';
  if (aHostIp !== bHostIp) return compareStrings(aHostIp, bHostIp);
  return (a.hostPort ?? -1) - (b.hostPort ?? -1);
}

function compareMounts(a: ContainerMount, b: ContainerMount): number {
  return compareStrings(a.destination, b.destination);
}

/** Loosely-typed candidate produced by either Docker API shape before validation and sorting. */
export interface RawPortCandidate {
  containerPort: number;
  protocol: string | undefined;
  hostIp: string | null | undefined;
  // eslint-disable-next-line local/no-overwide-union -- the list and inspect API shapes differ: one sends the port as text, the other as a number
  hostPort: string | number | null | undefined;
}

/** Shared by buildFromInspect and buildFromListEntry so both paths produce identical canonical output for the same container. */
export function normalizePorts(candidates: RawPortCandidate[]): ContainerPort[] {
  const result: ContainerPort[] = [];

  for (const candidate of candidates) {
    if (!Number.isFinite(candidate.containerPort) || !candidate.protocol) continue;

    const hostIp = candidate.hostIp ? candidate.hostIp : null;
    const hostPortRaw = typeof candidate.hostPort === 'string' ? candidate.hostPort.trim() : candidate.hostPort;

    if (hostPortRaw === null || hostPortRaw === undefined || hostPortRaw === '') {
      result.push({ containerPort: candidate.containerPort, protocol: candidate.protocol, hostIp: null, hostPort: null });
      continue;
    }

    const hostPort = Number(hostPortRaw);
    if (!Number.isFinite(hostPort)) continue;
    result.push({
      containerPort: candidate.containerPort,
      protocol: candidate.protocol,
      hostIp,
      hostPort,
    });
  }

  return result.sort(comparePorts);
}

/** NetworkSettings.Ports value is null at runtime for exposed-but-unpublished ports, despite the dockerode type saying array. */
export function portCandidatesFromInspect(
  ports: Dockerode.ContainerInspectInfo['NetworkSettings']['Ports'] | null | undefined,
): RawPortCandidate[] {
  const candidates: RawPortCandidate[] = [];
  if (!ports) return candidates;

  for (const [key, bindings] of Object.entries(ports)) {
    const [containerPortRaw, protocol] = key.split('/');
    const containerPort = Number(containerPortRaw);

    if (!bindings || bindings.length === 0) {
      candidates.push({ containerPort, protocol, hostIp: null, hostPort: null });
      continue;
    }

    for (const binding of bindings) {
      candidates.push({ containerPort, protocol, hostIp: binding.HostIp, hostPort: binding.HostPort });
    }
  }

  return candidates;
}

/** c.Ports is an array of {IP?, PrivatePort, PublicPort?, Type}; IP/PublicPort are absent when unpublished. */
export function portCandidatesFromList(ports: Dockerode.Port[] | null | undefined): RawPortCandidate[] {
  if (!ports) return [];
  return ports.map((port) => ({
    containerPort: port.PrivatePort,
    protocol: port.Type,
    hostIp: port.IP ?? null,
    hostPort: port.PublicPort ?? null,
  }));
}

/**
 * For named volumes, inspect's Source is the resolved host path
 * (/var/lib/docker/volumes/<name>/_data) while listContainers' Source is "".
 * Name is present and identical in both shapes, so it is the canonical
 * source for volume mounts; Source remains canonical for bind mounts.
 */
export function normalizeMounts(
  mounts: Array<{ Type?: string; Name?: string; Source?: string; Destination?: string; RW?: boolean }> | null | undefined,
): ContainerMount[] {
  const result: ContainerMount[] = [];
  if (!mounts) return result;

  for (const mount of mounts) {
    if (!mount.Type || !mount.Destination) continue;
    const source = mount.Type === 'volume' && mount.Name ? mount.Name : (mount.Source ?? '');
    result.push({
      type: mount.Type,
      source,
      destination: mount.Destination,
      rw: mount.RW ?? false,
    });
  }

  return result.sort(compareMounts);
}

function buildFromInspect(inspectData: Dockerode.ContainerInspectInfo): MinimalContainerInfo {
  const state = inspectData.State?.Status ?? 'unknown';
  return {
    Id: inspectData.Id,
    Names: [inspectData.Name],
    State: state,
    Image: inspectData.Config?.Image ?? '',
    ImageID: inspectData.Image,
    imageDigest: null,
    Labels: inspectData.Config?.Labels ?? {},
    StartedAt: normalizeTimestamp(inspectData.State?.StartedAt),
    FinishedAt: normalizeTimestamp(inspectData.State?.FinishedAt),
    ExitCode: normalizeExitCode(state, inspectData.State?.ExitCode),
    Ports: normalizePorts(portCandidatesFromInspect(inspectData.NetworkSettings?.Ports)),
    Mounts: normalizeMounts(inspectData.Mounts),
  };
}

function buildFromListEntry(c: Dockerode.ContainerInfo): MinimalContainerInfo {
  return {
    Id: c.Id,
    Names: c.Names,
    State: c.State,
    Image: c.Image,
    ImageID: c.ImageID,
    imageDigest: null,
    Labels: c.Labels,
    StartedAt: null,
    FinishedAt: null,
    ExitCode: null,
    Ports: normalizePorts(portCandidatesFromList(c.Ports)),
    Mounts: normalizeMounts(c.Mounts),
  };
}

export type BroadcasterEvent =
  | { op: 'init'; containers: MinimalContainerInfo[] }
  | { op: 'upsert'; container: MinimalContainerInfo }
  | { op: 'destroy'; containerId: string };

export interface DockerEventMessage {
  Type?: string;
  Action?: string;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
  id?: string;
  status?: string;
}

/** A container list being read, with what later events changed meanwhile. Null means destroyed. */
interface OpenList {
  startedAt: number;
  changes: Map<string, MinimalContainerInfo | null>;
}

/** The inspect an event started, numbered like the event. */
interface OpenInspect {
  containerId: string;
  eventAt: number;
}

interface BroadcasterState {
  /** All containers, keyed by container ID. Populated from listContainers({ all: true }) on first subscribe. */
  containers: Map<string, MinimalContainerInfo>;
  subscribers: Set<(event: BroadcasterEvent) => void>;
  eventsStream: Readable | null;
  reconnecting: boolean;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  docker: Dockerode | null;
  reconnectFailures: number;
  /** Bumped when the last subscriber leaves, so work started for an earlier subscription cannot write into this one's state. */
  generation: number;
  /** Numbers events and lists in the order they began, because reads of Docker can end in another order. */
  sequence: number;
  lastListStarted: number;
  /** The newest list written to `containers`. Zero until the first one is. */
  lastListApplied: number;
  starting: Promise<void> | null;
  openLists: Set<OpenList>;
  /** A running inspect that is no longer in here is outdated: something newer was applied to its container. */
  openInspects: Set<OpenInspect>;
}

const state: BroadcasterState = {
  containers: new Map(),
  subscribers: new Set(),
  eventsStream: null,
  reconnecting: false,
  reconnectTimer: null,
  docker: null,
  reconnectFailures: 0,
  generation: 0,
  sequence: 0,
  lastListStarted: 0,
  lastListApplied: 0,
  starting: null,
  openLists: new Set(),
  openInspects: new Set(),
};

function broadcastToAll(event: BroadcasterEvent): void {
  for (const cb of state.subscribers) {
    try {
      cb(event);
    } catch (err) {
      console.error('[DockerEventsBroadcaster] Subscriber callback threw:', err);
    }
  }
}

/**
 * Compute exponential backoff delay.
 * Base 500ms, doubles each failure, capped at 32s.
 */
function backoffDelay(failures: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** failures, BACKOFF_CAP_MS);
}

/** A pull or push can change the digest of an image while a container that uses it is still being read. */
function withNewestDigest(container: MinimalContainerInfo): MinimalContainerInfo {
  return { ...container, imageDigest: imageDigestCache.get(digestKey(container.ImageID, container.Image))?.digest ?? container.imageDigest };
}

function applyChange(eventAt: number, containerId: string, read: MinimalContainerInfo | null): void {
  const container = read && withNewestDigest(read);
  for (const list of state.openLists) {
    if (eventAt > list.startedAt) list.changes.set(containerId, container);
  }
  for (const inspect of state.openInspects) {
    if (inspect.containerId === containerId && inspect.eventAt < eventAt) state.openInspects.delete(inspect);
  }
  if (container) {
    state.containers.set(containerId, container);
    broadcastToAll({ op: 'upsert', container });
  } else {
    state.containers.delete(containerId);
    broadcastToAll({ op: 'destroy', containerId });
  }
}

/** Pulling or pushing the content a container already runs changes neither its image ID nor the container, so no container event follows. */
async function refreshImagesNotFromRegistry(docker: Dockerode): Promise<void> {
  await Promise.all([...imageDigestCache].map(async ([key, { imageId, image, digest }]) => {
    if (digest !== NOT_FROM_REGISTRY) return;
    const imageDigest = await readImageDigest(docker, imageId, image).catch((err: unknown) => {
      // A rebuild can delete the image of a running container. The worker then keeps the digest it has.
      if (isNotFound(err)) imageDigestCache.delete(key);
      else logImageInspectFailure(imageId, err);
      return null;
    });
    if (!imageDigest) return;
    imageDigestCache.set(key, { imageId, image, digest: imageDigest });
    for (const known of state.containers.values()) {
      if (known.ImageID !== imageId || known.Image !== image) continue;
      const container = withNewestDigest(known);
      state.containers.set(container.Id, container);
      broadcastToAll({ op: 'upsert', container });
    }
  }));
}

async function handleDockerEvent(event: DockerEventMessage): Promise<void> {
  const eventType = event.Type;
  const action = event.Action;
  const containerId = event.Actor?.ID ?? event.id;

  if (eventType === 'image' && (action === 'pull' || action === 'push')) {
    pullsAndPushes++;
    if (state.docker) await refreshImagesNotFromRegistry(state.docker);
    return;
  }
  if (eventType !== 'container') return;
  if (!action || !RELEVANT_ACTIONS.has(action)) return;
  if (!containerId) return;
  // Docker puts the container's labels in the event attributes.
  if (isHiddenContainer(event.Actor?.Attributes)) return;

  const eventAt = ++state.sequence;
  if (action === 'destroy') {
    applyChange(eventAt, containerId, null);
    return;
  }

  const docker = state.docker;
  if (!docker) return;
  const inspect: OpenInspect = { containerId, eventAt };
  state.openInspects.add(inspect);

  try {
    const inspectData = await docker.getContainer(containerId).inspect();
    const containerInfo = buildFromInspect(inspectData);
    containerInfo.imageDigest = await resolveImageDigest(docker, containerInfo.ImageID, containerInfo.Image);
    if (!state.openInspects.has(inspect)) return;
    applyChange(eventAt, containerId, containerInfo);
  } catch (err: unknown) {
    if (!state.openInspects.has(inspect)) return;
    if (isNotFound(err)) {
      applyChange(eventAt, containerId, null);
    } else {
      // Treat non-404 errors as transient: do not update state or broadcast.
      // The next event for this container will retry naturally.
      const statusCode = (typeof err === 'object' && err !== null && 'statusCode' in err)
        ? (err as { statusCode: number }).statusCode
        : undefined;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DockerEventsBroadcaster] Transient inspect error after '${action}' for ${containerId}:`, { action, containerId, statusCode, message });
    }
  } finally {
    state.openInspects.delete(inspect);
  }
}

/**
 * List all containers and enrich each with inspect() in parallel so we can
 * populate StartedAt/FinishedAt/ExitCode (not available from listContainers).
 * If an individual inspect fails, fall back to the listContainers fields for
 * that container with null timestamps/exit code, don't fail the whole init.
 */
async function listAndEnrichContainers(docker: Dockerode): Promise<MinimalContainerInfo[]> {
  // Images without a digest are read again. One of them may have been pulled or pushed while no event stream was open.
  for (const [key, { digest }] of imageDigestCache) if (!digest) imageDigestCache.delete(key);
  const listed = (await docker.listContainers({ all: true })).filter((c) => !isHiddenContainer(c.Labels));
  const enriched = await Promise.all(
    listed.map(async (c): Promise<MinimalContainerInfo> => {
      try {
        const inspectData = await docker.getContainer(c.Id).inspect();
        const containerInfo = buildFromInspect(inspectData);
        containerInfo.imageDigest = await resolveImageDigest(docker, containerInfo.ImageID, containerInfo.Image);
        return containerInfo;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[DockerEventsBroadcaster] Inspect failed for ${c.Id} during init, using listContainers fallback:`, message);
        return buildFromListEntry(c);
      }
    }),
  );
  return enriched;
}

function scheduleReconnect(docker: Dockerode): void {
  state.reconnecting = true;
  const delay = backoffDelay(state.reconnectFailures);
  const isFirstFailure = state.reconnectFailures === 0;
  const isLogInterval = state.reconnectFailures % 10 === 0 && state.reconnectFailures > 0;

  if (isFirstFailure) {
    console.error(`[DockerEventsBroadcaster] Events stream disconnected, reconnecting (attempt 1, delay ${delay}ms)`);
  } else if (isLogInterval) {
    console.warn(`[DockerEventsBroadcaster] Still reconnecting after ${state.reconnectFailures} attempts (delay ${delay}ms)`);
  } else {
    console.debug(`[DockerEventsBroadcaster] Reconnect attempt ${state.reconnectFailures + 1} (delay ${delay}ms)`);
  }

  state.reconnectFailures++;
  state.reconnectTimer = setTimeout(async () => {
    state.reconnectTimer = null;
    state.reconnecting = false; // Clear before calling startEventsSubscription
    if (state.subscribers.size === 0) {
      return;
    }
    await startEventsSubscription(docker, true);
  }, delay);
}

async function startEventsSubscription(docker: Dockerode, isReconnect = false): Promise<void> {
  state.reconnecting = true;
  const generation = state.generation;

  try {
    // @types/dockerode 4.0.1 types getEvents() result as any; cast required to use Readable API
    const stream = await docker.getEvents({
      filters: { type: ['container', 'image'] },
    }) as unknown as Readable;
    if (generation !== state.generation) {
      stream.destroy?.();
      return;
    }

    state.eventsStream = stream;
    state.reconnecting = false;

    let buffer = '';
    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (!line) continue;
        let event: DockerEventMessage;
        try {
          event = JSON.parse(line);
        } catch {
          console.warn('[DockerEventsBroadcaster] Dropped malformed SSE frame:', line.slice(0, 200));
          continue;
        }
        handleDockerEvent(event).catch((err) => {
          console.error('Error handling Docker event:', err);
        });
      }
    });

    stream.on('error', (err: Error) => {
      if (state.eventsStream !== stream) return;
      console.error('Docker events stream error:', err.message);
      state.eventsStream = null;
      scheduleReconnect(docker);
    });

    stream.on('end', () => {
      if (state.eventsStream !== stream) return;
      state.eventsStream = null;
      scheduleReconnect(docker);
    });
  } catch (err) {
    if (generation !== state.generation) return;
    console.error('Failed to subscribe to Docker events:', err);
    state.eventsStream = null;
    scheduleReconnect(docker);
    return;
  }

  if (isReconnect && await loadContainers(docker)) {
    broadcastToAll({ op: 'init', containers: [...state.containers.values()] });
  }
}

/**
 * Replaces `containers` with a fresh list and resolves to whether it did. An event that arrives meanwhile wins over
 * the list, and the list wins over an inspect that began before it. A failed list closes the stream, so the reconnect
 * that follows lists again.
 */
async function loadContainers(docker: Dockerode): Promise<boolean> {
  const generation = state.generation;
  const list: OpenList = { startedAt: ++state.sequence, changes: new Map() };
  state.lastListStarted = list.startedAt;
  state.openLists.add(list);
  try {
    const listed = await listAndEnrichContainers(docker);
    if (generation !== state.generation || list.startedAt < state.lastListApplied) return false;
    state.lastListApplied = list.startedAt;
    state.reconnectFailures = 0;
    state.containers = new Map(listed.map((c) => [c.Id, c]));
    for (const [id, container] of list.changes) {
      if (container) state.containers.set(id, container);
      else state.containers.delete(id);
    }
    for (const [id, container] of state.containers) state.containers.set(id, withNewestDigest(container));
    for (const inspect of state.openInspects) {
      if (inspect.eventAt < list.startedAt) state.openInspects.delete(inspect);
    }
    return true;
  } catch (err) {
    if (generation !== state.generation || list.startedAt !== state.lastListStarted) return false;
    console.error('[DockerEventsBroadcaster] Failed to list containers:', err);
    const stream = state.eventsStream;
    if (stream) {
      state.eventsStream = null;
      stream.destroy?.();
      scheduleReconnect(docker);
    }
    return false;
  } finally {
    state.openLists.delete(list);
  }
}

async function startFirstSubscription(docker: Dockerode): Promise<void> {
  if (!state.eventsStream && !state.reconnecting) {
    await startEventsSubscription(docker);
  }
  await loadContainers(docker);
}

/**
 * Subscribe to all Docker container lifecycle events.
 *
 * The callback receives an `init` event with the current container snapshot,
 * then `upsert` and `destroy` events as containers change. A subscriber that
 * arrives while the first one's snapshot is listed waits for that snapshot, and
 * can get an `upsert` or `destroy` before its `init` for a change made meanwhile.
 * When the first list fails, the `init` comes with the first list that succeeds,
 * since an empty one would read as every container being gone.
 *
 * Returns an unsubscribe function. When all subscribers unsubscribe, the shared
 * Docker events stream is torn down automatically.
 */
export async function subscribe(
  docker: Dockerode,
  callback: (event: BroadcasterEvent) => void,
): Promise<() => void> {
  // Register synchronously before any await so concurrent subscribe() calls
  // see a non-zero size and skip the bootstrap.
  const isFirst = state.subscribers.size === 0;
  state.subscribers.add(callback);
  state.docker = docker;

  if (isFirst) {
    const starting = startFirstSubscription(docker);
    state.starting = starting;
    await starting;
    if (state.starting === starting) state.starting = null;
  } else if (state.starting) {
    await state.starting;
  }

  if (state.lastListApplied > 0) callback({ op: 'init', containers: [...state.containers.values()] });

  return function unsubscribe(): void {
    state.subscribers.delete(callback);
    if (state.subscribers.size === 0) {
      if (state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
      }
      if (state.eventsStream) {
        state.eventsStream.destroy?.();
        state.eventsStream = null;
      }
      state.reconnecting = false;
      state.reconnectFailures = 0;
      state.docker = null;
      state.generation++;
      state.lastListApplied = 0;
      state.openInspects.clear();
      state.containers.clear();
    }
  };
}

/** Reset shared singleton state. Intended for use in tests only. */
export function _resetBroadcasterForTesting(): void {
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.eventsStream) {
    state.eventsStream.destroy?.();
    state.eventsStream = null;
  }
  state.containers.clear();
  state.subscribers.clear();
  state.reconnecting = false;
  state.reconnectFailures = 0;
  state.docker = null;
  state.generation++;
  state.lastListStarted = 0;
  state.lastListApplied = 0;
  state.starting = null;
  state.openLists.clear();
  state.openInspects.clear();
}

/**
 * Simulate a Docker event flowing through the broadcaster. Intended for tests only.
 * The docker parameter is accepted for API compatibility with callers that pass a
 * Dockerode instance; state.docker is used internally (already set by subscribe()).
 */
export async function _handleDockerEventForTesting(
  _docker: Dockerode,
  event: DockerEventMessage,
): Promise<void> {
  return handleDockerEvent(event);
}
