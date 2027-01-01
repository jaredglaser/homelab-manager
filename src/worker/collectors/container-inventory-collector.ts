import type {
  AgentContainerEvent,
  ContainerState,
  ContainerPort,
  ContainerMount,
  InventorySnapshotContainer,
  InventoryUpdateContainer,
} from '@/types/docker-inventory';
import { zAgentContainerEvent } from '@homelab-manager/agent/types/protocol';
import { isDatabaseAway } from '@/lib/database/database-away';
import type { DockerContainerEventRepository } from '@/lib/database/repositories/docker-container-event-repository';
import type { EntityMetadataRepository } from '@/lib/database/repositories/entity-metadata-repository';
import { computeServiceKey } from '@/lib/utils/docker-hierarchy-builder';
import { BaseCollector } from './base-collector';
import { connectAgentSseStream } from './agent-sse-stream';

/** Minimal host descriptor shared by agent-based collectors. */
export interface ManagedHostInfo {
  name: string;
  agentUrl: string;
}

/** Injectable connector so tests can supply parsed events without opening a byte stream. */
type StreamConnector = typeof connectAgentSseStream;

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Mirrors the agent's comparePorts (docker-events-broadcaster.ts) so canonical ordering agrees. */
function comparePorts(a: ContainerPort, b: ContainerPort): number {
  if (a.containerPort !== b.containerPort) return a.containerPort - b.containerPort;
  if (a.protocol !== b.protocol) return compareStrings(a.protocol, b.protocol);
  const aHostIp = a.hostIp ?? '';
  const bHostIp = b.hostIp ?? '';
  if (aHostIp !== bHostIp) return compareStrings(aHostIp, bHostIp);
  return (a.hostPort ?? -1) - (b.hostPort ?? -1);
}

/** Mirrors the agent's compareMounts (docker-events-broadcaster.ts) so canonical ordering agrees. */
function compareMounts(a: ContainerMount, b: ContainerMount): number {
  return compareStrings(a.destination, b.destination);
}

/** PostgreSQL jsonb does not preserve object key order, so a hydrated DB row's ports/mounts never
 * JSON.stringify-match a live SSE frame with the same content; canonicalize through sorted tuple
 * arrays (positional, not key-order dependent) instead. */
function computeDetailsFingerprint(ports: ContainerPort[], mounts: ContainerMount[]): string {
  const portTuples = [...ports].sort(comparePorts).map((p) => [p.containerPort, p.protocol, p.hostIp, p.hostPort]);
  const mountTuples = [...mounts].sort(compareMounts).map((m) => [m.type, m.source, m.destination, m.rw]);
  return JSON.stringify([portTuples, mountTuples]);
}

/** Per-container state held in memory to avoid redundant DB writes. */
interface CachedContainerState {
  name: string | null;
  state: ContainerState | null;
  eventType: 'upsert' | 'destroy';
  detailsFingerprint: string;
  imageDigest: string | null;
  startedAt: number | null;
}

function startTime(startedAt: string | null): number | null {
  return startedAt === null ? null : new Date(startedAt).getTime();
}

export class ContainerInventoryCollector extends BaseCollector {
  readonly name: string;
  /** Widen base `signal` visibility so callers can observe lifecycle abort state. */
  override readonly signal: AbortSignal;
  /** Per-cycle controller for the in-flight SSE fetch, distinct from BaseCollector's lifecycle signal so a DB-write failure can abort just the current cycle. */
  private collectAbort: AbortController | null = null;
  /** Coalesce window per container; collapses a restart-loop's A→B→A flap into zero writes. */
  private static readonly FLAP_WINDOW_MS = 250;
  private readonly host: ManagedHostInfo;
  private readonly signer: () => Promise<string>;
  private readonly eventRepository: DockerContainerEventRepository;
  private readonly metadataRepository: EntityMetadataRepository | null;
  private readonly streamConnector: StreamConnector;
  private readonly caCertPem: string | null;

  /** In-memory cache of last-written (state, eventType) per containerId on this host. */
  private readonly stateCache = new Map<string, CachedContainerState>();
  private hydrated = false;
  /** Not hydrated from the DB like stateCache: re-registering on restart is an idempotent upsert. */
  private readonly registeredContainers = new Set<string>();
  /** Pending write timers keyed by containerId, holding the latest snapshot per container. */
  private readonly pendingWrites = new Map<string, { container: InventorySnapshotContainer | InventoryUpdateContainer | null; eventType: 'upsert' | 'destroy'; timer: ReturnType<typeof setTimeout> }>();

  constructor(
    host: ManagedHostInfo,
    signer: () => Promise<string>,
    repository: DockerContainerEventRepository,
    parentAbortController?: AbortController,
    streamConnector?: StreamConnector,
    metadataRepository?: EntityMetadataRepository,
    caCertPem?: string | null,
  ) {
    super(undefined, undefined, parentAbortController);
    this.signal = this.abortController.signal;
    this.host = host;
    this.signer = signer;
    this.eventRepository = repository;
    this.metadataRepository = metadataRepository ?? null;
    this.name = `ContainerInventoryCollector[${host.name}]`;
    this.streamConnector = streamConnector ?? connectAgentSseStream;
    this.caCertPem = caCertPem ?? null;
  }

  /**
   * Populate the in-memory cache from the DB so restarts don't re-emit unchanged state. Rejects while the database is
   * away, so that the cycle is retried: with an empty cache, containers that are gone would never be recorded as removed.
   */
  private async hydrateCache(): Promise<void> {
    try {
      const snapshot = await this.useDatabase(() => this.eventRepository.getCurrentSnapshot());
      for (const row of snapshot) {
        if (row.host !== this.host.name) continue;
        const name = row.eventType === 'upsert' ? row.name : null;
        const state = row.eventType === 'upsert' ? row.state : null;
        const detailsFingerprint = row.eventType === 'upsert'
          ? computeDetailsFingerprint(row.ports, row.mounts)
          : computeDetailsFingerprint([], []);
        const imageDigest = row.eventType === 'upsert' ? row.imageDigest : null;
        this.stateCache.set(row.containerId, { name, state, eventType: row.eventType, detailsFingerprint, imageDigest, startedAt: row.eventType === 'upsert' ? row.startedAt?.getTime() ?? null : null });
      }
    } catch (err) {
      if (isDatabaseAway(err)) throw err;
      console.error(`[ContainerInventoryCollector] Failed to hydrate cache for ${this.host.name}:`, err);
    }
    this.hydrated = true;
  }

  protected async collect(): Promise<void> {
    if (!this.hydrated) await this.hydrateCache();
    const cycleAbort = new AbortController();
    this.collectAbort = cycleAbort;
    const onLifecycleAbort = () => cycleAbort.abort();
    this.signal.addEventListener('abort', onLifecycleAbort, { once: true });
    if (this.signal.aborted) cycleAbort.abort();

    try {
      const stream = await this.streamConnector({
        agentUrl: this.host.agentUrl,
        path: '/containers/events',
        signer: this.signer,
        signal: cycleAbort.signal,
        caCertPem: this.caCertPem,
      });

      let synced = false;
      for await (const raw of stream) {
        if (cycleAbort.signal.aborted) break;
        const parsed = zAgentContainerEvent.safeParse(raw);
        if (!parsed.success) {
          console.warn(
            '[ContainerInventoryCollector]',
            this.host.name,
            'dropped SSE frame failing schema validation:',
            parsed.error.issues,
          );
          continue;
        }
        await this.handleEvent(parsed.data);
        // After the first handled frame, not on connect: the agent still answers while the database is down.
        if (!synced) {
          synced = true;
          this.resetBackoff();
        }
      }

      if (cycleAbort.signal.aborted && !this.signal.aborted) {
        throw this.reconnectError(cycleAbort.signal.reason);
      }
    } catch (err) {
      // Drop pending flap-window timers so stale pre-error state doesn't fire after reconnect.
      for (const { timer } of this.pendingWrites.values()) {
        clearTimeout(timer);
      }
      this.pendingWrites.clear();
      // A read cut short by triggerReconnect() rejects with an AbortError, so report it as the reconnect it is.
      if (cycleAbort.signal.aborted && !this.signal.aborted) throw this.reconnectError(cycleAbort.signal.reason);
      throw err;
    } finally {
      // Otherwise a write that throws mid-stream leaves this cycle's agent connection open, one more per retry.
      cycleAbort.abort();
      this.signal.removeEventListener('abort', onLifecycleAbort);
      if (this.collectAbort === cycleAbort) this.collectAbort = null;
    }
  }

  private reconnectError(cause: unknown): unknown {
    if (isDatabaseAway(cause)) return cause;
    return new Error(`[ContainerInventoryCollector] ${this.host.name} cycle aborted to force reconnect`);
  }

  /** Tears down the current cycle and reconnects; reconcileInit re-syncs state from the agent. */
  private triggerReconnect(reason: string, cause: unknown): void {
    // Drop pending flap-window timers; racing more stale writes ahead of the resync is pointless.
    for (const { timer } of this.pendingWrites.values()) {
      clearTimeout(timer);
    }
    this.pendingWrites.clear();
    if (!isDatabaseAway(cause)) console.error(`[ContainerInventoryCollector] ${this.host.name} ${reason}; triggering reconnect to resync`, cause);
    this.collectAbort?.abort(cause);
  }

  private async handleEvent(event: AgentContainerEvent): Promise<void> {
    if (event.op === 'init') {
      // Narrowed to InventorySnapshotContainer[]; labels are authoritative here.
      await this.reconcileInit(event.containers);
    } else if (event.op === 'upsert') {
      this.scheduleWrite(event.container, 'upsert');
    } else if (event.op === 'destroy') {
      this.scheduleDestroyWrite(event.containerId);
    }
  }

  /** On reconnect, diff the fresh snapshot against the cache: upsert changed containers, destroy vanished ones. */
  private async reconcileInit(containers: InventorySnapshotContainer[]): Promise<void> {
    // Cancel pending flap-window timers; they captured stale pre-reconnect state.
    for (const { timer } of this.pendingWrites.values()) {
      clearTimeout(timer);
    }
    this.pendingWrites.clear();

    const incomingIds = new Set(containers.map((c) => c.id));

    // Before the diff: cache-hit containers get no writeEvent, so this loop is the
    // only retry path for a registration whose first attempt failed.
    const runningIds = new Set(containers.filter((c) => c.state === 'running').map((c) => c.id));
    for (const container of containers) {
      await this.registerContainerMetadata(container, runningIds);
    }

    for (const container of containers) {
      if (!this.isRecorded(container)) await this.writeEvent(container, 'upsert');
    }

    for (const [containerId, cached] of this.stateCache) {
      if (!incomingIds.has(containerId) && cached.eventType !== 'destroy') {
        await this.writeDestroyEvent(containerId);
      }
    }
  }

  /** A null digest is no difference: the agent sends it when it cannot read the image, for example because a rebuild deleted it. */
  private isRecorded(container: InventorySnapshotContainer): boolean {
    const cached = this.stateCache.get(container.id);
    return cached?.eventType === 'upsert'
      && cached.name === container.name
      && cached.state === container.state
      && cached.startedAt === startTime(container.startedAt)
      && cached.detailsFingerprint === computeDetailsFingerprint(container.ports, container.mounts)
      && (container.imageDigest === null || cached.imageDigest === container.imageDigest);
  }

  /** Schedules a write behind FLAP_WINDOW_MS; only the final state within the window is written, and only if it changed. */
  private scheduleWrite(
    container: InventorySnapshotContainer | InventoryUpdateContainer,
    eventType: 'upsert',
  ): void {
    const existing = this.pendingWrites.get(container.id);
    if (existing) {
      clearTimeout(existing.timer);
    }

    const timer = globalThis.setTimeout(() => {
      this.pendingWrites.delete(container.id);
      if (this.isRecorded(container)) return;
      this.writeEvent(container, eventType).catch((err) => {
        this.triggerReconnect(`DB write failed for ${container.id}`, err);
      });
    }, ContainerInventoryCollector.FLAP_WINDOW_MS);

    this.pendingWrites.set(container.id, { container, eventType, timer });
  }

  private scheduleDestroyWrite(containerId: string): void {
    const existing = this.pendingWrites.get(containerId);
    if (existing) {
      clearTimeout(existing.timer);
    }

    const timer = globalThis.setTimeout(() => {
      this.pendingWrites.delete(containerId);
      const cached = this.stateCache.get(containerId);
      if (cached?.eventType === 'destroy') return;
      this.writeDestroyEvent(containerId).catch((err) => {
        this.triggerReconnect(`DB destroy-write failed for ${containerId}`, err);
      });
    }, ContainerInventoryCollector.FLAP_WINDOW_MS);

    this.pendingWrites.set(containerId, { container: null, eventType: 'destroy', timer });
  }

  private async writeEvent(
    container: InventorySnapshotContainer | InventoryUpdateContainer,
    eventType: 'upsert',
  ): Promise<void> {
    // Upsert frames carry labels per the protocol. The guard keeps the name
    // fallback if a frame ever ships without them.
    const labels = 'labels' in container ? container.labels : {};
    const serviceKey = computeServiceKey(labels, container.name);
    const detailsFingerprint = computeDetailsFingerprint(container.ports, container.mounts);
    const startedAt = startTime(container.startedAt);
    const imageDigest = container.imageDigest ?? this.stateCache.get(container.id)?.imageDigest ?? null;
    try {
      await this.useDatabase(() => this.eventRepository.insert({
        at: new Date(),
        host: this.host.name,
        containerId: container.id,
        eventType,
        state: container.state,
        name: container.name,
        image: container.image,
        imageDigest,
        labels,
        ports: container.ports,
        mounts: container.mounts,
        serviceKey,
        startedAt: startedAt === null ? null : new Date(startedAt),
        finishedAt: container.finishedAt ? new Date(container.finishedAt) : null,
        exitCode: container.exitCode,
      }));
      this.stateCache.set(container.id, { name: container.name, state: container.state, eventType, detailsFingerprint, imageDigest, startedAt });
      await this.registerContainerMetadata(container);
    } catch (err) {
      if (!isDatabaseAway(err)) console.error(`[ContainerInventoryCollector] DB error for ${this.host.name}/${container.id}:`, err);
      throw err;
    }
  }

  /**
   * Sole writer of service_key: only the inventory stream carries the labels
   * the label-derived key needs, and a second name-based writer would split
   * the fan-out's join into two namespaces. A failure here throws only
   * while the database is away, which ends the cycle. After any other failure the event
   * row is already written, and the next reconcileInit or streaming upsert retries the
   * registration.
   *
   * A container without compose labels keeps the key it was first registered with. Its icon and the history of the
   * containers it replaced are found by that key, so taking a new name into the key would lose both. See
   * `splitSharedKey` for the exception.
   */
  private async registerContainerMetadata(
    container: InventorySnapshotContainer | InventoryUpdateContainer,
    runningIds: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const repository = this.metadataRepository;
    if (!repository || this.registeredContainers.has(container.id)) return;
    const labels = 'labels' in container ? container.labels : {};
    const entity = `${this.host.name}/${container.id}`;
    try {
      const registeredKey = await this.useDatabase(() => repository.getServiceKeyForEntity(entity));
      let serviceKey = computeServiceKey(labels, registeredKey ?? container.name);
      if (serviceKey === registeredKey && serviceKey !== computeServiceKey(labels, container.name)) {
        serviceKey = await this.splitSharedKey(repository, container, serviceKey, runningIds);
      }
      await this.useDatabase(() => repository.upsertEntityMetadataBatch([
        { entity, key: 'name', value: container.name },
        { entity, key: 'image', value: container.image },
        { entity, key: 'service_key', value: serviceKey },
      ]));
      this.registeredContainers.add(container.id);
    } catch (err) {
      if (isDatabaseAway(err)) throw err;
      console.error(`[ContainerInventoryCollector] Metadata registration failed for ${this.host.name}/${container.id}:`, err);
    }
  }

  /**
   * Gives a renamed container its own key and a copy of its icon when another running container has the same key,
   * because the history averages all containers of a key. This happens when a container is renamed and a new one is
   * started under the old name. It is checked only when the worker starts. Tools such as Portainer replace a container
   * that way and remove the old one seconds later, and the new one should then show the old one's history.
   */
  private async splitSharedKey(
    repository: EntityMetadataRepository,
    container: InventorySnapshotContainer,
    sharedKey: string,
    runningIds: ReadonlySet<string>,
  ): Promise<string> {
    if (!runningIds.has(container.id)) return sharedKey;
    const host = this.host.name;
    const linkedIds = await this.useDatabase(() => repository.getLinkedContainerIds(`${host}/${container.id}`, host));
    if (!linkedIds.some((id) => id !== container.id && runningIds.has(id))) return sharedKey;
    await this.useDatabase(() => repository.migrateServiceIcon({ from: `${host}/${sharedKey}`, to: `${host}/${container.name}` }));
    return container.name;
  }

  private async writeDestroyEvent(containerId: string): Promise<void> {
    try {
      await this.useDatabase(() => this.eventRepository.insert({
        at: new Date(),
        host: this.host.name,
        containerId,
        eventType: 'destroy',
      }));
      this.stateCache.set(containerId, { name: null, state: null, eventType: 'destroy', detailsFingerprint: computeDetailsFingerprint([], []), imageDigest: null, startedAt: null });
    } catch (err) {
      if (!isDatabaseAway(err)) console.error(`[ContainerInventoryCollector] DB destroy error for ${this.host.name}/${containerId}:`, err);
      throw err;
    }
  }

  override async [Symbol.asyncDispose](): Promise<void> {
    await super[Symbol.asyncDispose]();
    for (const { timer } of this.pendingWrites.values()) {
      clearTimeout(timer);
    }
    this.pendingWrites.clear();
  }
}
