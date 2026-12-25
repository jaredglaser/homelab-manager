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
const RELEVANT_ACTIONS = new Set(['start', 'stop', 'die', 'restart', 'create', 'destroy', 'pause', 'unpause']);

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

export const zDockerInfo = z.object({ Driver: z.string().min(1), DriverStatus: z.array(z.array(z.string())).nullish() });

export function usesOlderImageStore({ DriverStatus }: z.infer<typeof zDockerInfo>): boolean {
  return !DriverStatus?.some(([key, value]) => key === 'driver-type' && value === 'io.containerd.snapshotter.v1');
}

export const zImageOrigin = z.object({
  RepoDigests: z.array(z.string()).nullish(),
  Identity: z.object({ Build: z.array(z.unknown()).nullish(), Pull: z.array(z.unknown()).nullish() }).nullish(),
});
type ImageOrigin = z.infer<typeof zImageOrigin>;

/**
 * The older image store gives an image a repo digest when it is pulled or pushed, and keeps it. In the containerd
 * store a pulled image loses its repo digest once its tag moves on, so there only `Identity` tells.
 */
export function isNotFromRegistry({ RepoDigests, Identity }: ImageOrigin, olderImageStore: boolean): boolean {
  if (Identity) return !!Identity.Build?.length && !Identity.Pull?.length;
  return olderImageStore && RepoDigests?.length === 0;
}

/**
 * RepoDigests lives on the image inspect, not the container inspect, so each
 * container event would otherwise cost an extra Docker call. The cache is keyed
 * by the image ID (immutable per pull), never by the tag ref: a re-pulled
 * `latest` keeps its ref while the digest changes. A failed inspect is not
 * cached so the next event retries. `NOT_FROM_REGISTRY` can end while the ID
 * stays, so pull and push events read those images again.
 */
const imageDigestCache = new Map<string, string | null>();
let pullsAndPushes = 0;
/** False when Docker did not say, so that an image without `Identity` counts as unknown. */
let olderImageStore = Promise.resolve(false);

async function readOlderImageStore(docker: Dockerode): Promise<boolean> {
  try {
    return usesOlderImageStore(zDockerInfo.parse(await docker.info()));
  } catch (err) {
    console.error('[DockerEventsBroadcaster] Could not read which image store Docker uses:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function readImageDigest(docker: Dockerode, imageRef: string): Promise<string | null> {
  const inspectData: Dockerode.ImageInspectInfo & ImageOrigin = await docker.getImage(imageRef).inspect();
  if (isNotFromRegistry(inspectData, await olderImageStore)) return NOT_FROM_REGISTRY;
  const repoDigest = inspectData.RepoDigests?.[0];
  return repoDigest ? repoDigest.slice(repoDigest.indexOf('@') + 1) || null : null;
}

export async function resolveImageDigest(docker: Dockerode, imageRef: string): Promise<string | null> {
  if (imageDigestCache.has(imageRef)) return imageDigestCache.get(imageRef)!;
  const seen = pullsAndPushes;
  try {
    const digest = await readImageDigest(docker, imageRef);
    // Docker may have answered before the pull or push that came in meanwhile.
    if (seen !== pullsAndPushes) return await resolveImageDigest(docker, imageRef);
    imageDigestCache.set(imageRef, digest);
    return digest;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[DockerEventsBroadcaster] Image inspect failed for ${imageRef}:`, message);
    return null;
  }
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
  /** Bumped when a reconnect rebuilds `containers`, so a first list that started earlier does not write its older entries back as ghosts. */
  rebuilds: number;
  starting: Promise<void> | null;
  destroyedDuringList: Set<string> | null;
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
  rebuilds: 0,
  starting: null,
  destroyedDuringList: null,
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

function forgetContainer(containerId: string): void {
  state.containers.delete(containerId);
  state.destroyedDuringList?.add(containerId);
  broadcastToAll({ op: 'destroy', containerId });
}

/** Pulling or pushing the content a container already runs changes neither its image ID nor the container, so no container event follows. */
async function refreshImagesNotFromRegistry(docker: Dockerode): Promise<void> {
  const inUse = new Set([...state.containers.values()].map((c) => c.ImageID));
  await Promise.all([...imageDigestCache].map(async ([imageId, cached]) => {
    if (cached !== NOT_FROM_REGISTRY) return;
    if (!inUse.has(imageId)) {
      imageDigestCache.delete(imageId);
      return;
    }
    // A rebuild can delete the image of a running container, which keeps its answer.
    const imageDigest = await readImageDigest(docker, imageId).catch(() => null);
    if (!imageDigest) return;
    imageDigestCache.set(imageId, imageDigest);
    for (const known of state.containers.values()) {
      if (known.ImageID !== imageId) continue;
      const container = { ...known, imageDigest };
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
    // The containers of a first listing are known only once it ends.
    await state.starting;
    if (state.docker) await refreshImagesNotFromRegistry(state.docker);
    return;
  }
  if (eventType !== 'container') return;
  if (!action || !RELEVANT_ACTIONS.has(action)) return;
  if (!containerId) return;
  // Docker puts the container's labels in the event attributes.
  if (isHiddenContainer(event.Actor?.Attributes)) return;

  if (action === 'destroy') {
    forgetContainer(containerId);
    return;
  }

  const docker = state.docker;
  if (!docker) return;
  const generation = state.generation;

  try {
    const inspectData = await docker.getContainer(containerId).inspect();
    const containerInfo = buildFromInspect(inspectData);
    containerInfo.imageDigest = await resolveImageDigest(docker, inspectData.Image);
    if (generation !== state.generation) return;
    state.containers.set(containerId, containerInfo);
    broadcastToAll({ op: 'upsert', container: containerInfo });
  } catch (err: unknown) {
    if (generation !== state.generation) return;
    if (typeof err === 'object' && err !== null && 'statusCode' in err && (err as { statusCode: number }).statusCode === 404) {
      forgetContainer(containerId);
    } else {
      // Treat non-404 errors as transient: do not update state or broadcast.
      // The next event for this container will retry naturally.
      const statusCode = (typeof err === 'object' && err !== null && 'statusCode' in err)
        ? (err as { statusCode: number }).statusCode
        : undefined;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DockerEventsBroadcaster] Transient inspect error after '${action}' for ${containerId}:`, { action, containerId, statusCode, message });
    }
  }
}

/**
 * List all containers and enrich each with inspect() in parallel so we can
 * populate StartedAt/FinishedAt/ExitCode (not available from listContainers).
 * If an individual inspect fails, fall back to the listContainers fields for
 * that container with null timestamps/exit code, don't fail the whole init.
 */
async function listAndEnrichContainers(docker: Dockerode): Promise<MinimalContainerInfo[]> {
  // While no event stream is open, pulls and pushes go unseen and the host can change its image store.
  olderImageStore = readOlderImageStore(docker);
  for (const [imageId, digest] of imageDigestCache) if (!digest) imageDigestCache.delete(imageId);
  const listed = (await docker.listContainers({ all: true })).filter((c) => !isHiddenContainer(c.Labels));
  const enriched = await Promise.all(
    listed.map(async (c): Promise<MinimalContainerInfo> => {
      try {
        const inspectData = await docker.getContainer(c.Id).inspect();
        const containerInfo = buildFromInspect(inspectData);
        containerInfo.imageDigest = await resolveImageDigest(docker, inspectData.Image);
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

    // On reconnect, rebuild state from a fresh container list and emit a new init
    // so subscribers catch up on any events missed during the outage.
    if (isReconnect) {
      try {
        const freshList = await listAndEnrichContainers(docker);
        if (generation !== state.generation) {
          stream.destroy?.();
          return;
        }
        state.containers.clear();
        state.rebuilds++;
        for (const c of freshList) {
          state.containers.set(c.Id, c);
        }
        broadcastToAll({ op: 'init', containers: [...state.containers.values()] });
      } catch (listErr) {
        console.error('[DockerEventsBroadcaster] Failed to refresh container list on reconnect:', listErr);
      }
    }

    state.eventsStream = stream;
    state.reconnecting = false;
    state.reconnectFailures = 0; // Reset on success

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
      console.error('Docker events stream error:', err.message);
      state.eventsStream = null;
      scheduleReconnect(docker);
    });

    stream.on('end', () => {
      state.eventsStream = null;
      if (state.subscribers.size > 0) {
        scheduleReconnect(docker);
      } else {
        state.reconnecting = false;
      }
    });
  } catch (err) {
    if (generation !== state.generation) return;
    console.error('Failed to subscribe to Docker events:', err);
    state.eventsStream = null;
    scheduleReconnect(docker);
  }
}

/** The stream starts before the list, so a change made while the list runs is kept: an upsert's entry wins over the older list entry, and a destroyed id stays out. */
async function startFirstSubscription(docker: Dockerode): Promise<void> {
  const destroyed = new Set<string>();
  state.destroyedDuringList = destroyed;
  try {
    if (!state.eventsStream && !state.reconnecting) {
      await startEventsSubscription(docker);
    }
    const rebuilds = state.rebuilds;
    const allContainers = await listAndEnrichContainers(docker);
    if (rebuilds !== state.rebuilds) return;
    for (const c of allContainers) {
      if (!state.containers.has(c.Id) && !destroyed.has(c.Id)) {
        state.containers.set(c.Id, c);
      }
    }
  } catch (err) {
    console.error('Failed to list containers during broadcaster init:', err);
  } finally {
    state.destroyedDuringList = null;
  }
}

/**
 * Subscribe to all Docker container lifecycle events.
 *
 * The callback receives an `init` event with the current container snapshot,
 * then `upsert` and `destroy` events as containers change. A subscriber that
 * arrives while the first one's snapshot is listed waits for that snapshot, and
 * can get an `upsert` or `destroy` before its `init` for a change made meanwhile.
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

  callback({ op: 'init', containers: [...state.containers.values()] });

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
      // Nothing watches Docker until the next first subscribe, which keeps any entry still here over its fresh list.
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
  state.rebuilds = 0;
  state.starting = null;
  state.destroyedDuringList = null;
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
