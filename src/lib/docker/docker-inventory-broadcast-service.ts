import type { DockerInventorySnapshotContainer, DockerInventoryBroadcastEvent, DockerInventoryUpdateContainer } from '@/types/docker-inventory';
import { zDockerInventoryBroadcastEvent } from '@/types/docker-inventory';
import type { ContainerLabelsAndMounts, DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
import { listenWithReconnect, type ListenerConnection, type PgListener } from '@/lib/database/pg-listener';
import { connectServerListener, getServerPool } from '@/lib/database/snapshot-broadcaster';
import { HeldSubscribers, type HeldSubscriber } from '@/lib/database/held-subscribers';

type InventoryBroadcastCallback = (event: DockerInventoryBroadcastEvent) => void;

const SERVICE_NAME = 'DockerInventoryBroadcastService';
const DOCKER_CONTAINER_CHANNEL = 'docker_container_change';

export function rowToInventory(row: DockerContainerEventUpsertRow): DockerInventorySnapshotContainer {
  return {
    host: row.host,
    containerId: row.containerId,
    name: row.name,
    image: row.image,
    imageDigest: row.imageDigest ?? null,
    state: row.state,
    composeProject: row.composeProject,
    serviceKey: row.serviceKey ?? '',
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    exitCode: row.exitCode,
    labels: row.labels ?? {},
    ports: row.ports ?? [],
    mounts: row.mounts ?? [],
    updatedAt: row.at,
  };
}

/**
 * Convert a raw NOTIFY payload to DockerInventoryUpdateContainer.
 * Validates required fields and throws a descriptive error if they are missing.
 */
export function notifyPayloadToInventory(payload: Record<string, unknown>): DockerInventoryUpdateContainer {
  const host = payload.host;
  const containerId = payload.container_id;
  const eventType = payload.event_type;
  const at = payload.at;

  if (typeof host !== 'string' || !host) {
    throw new Error(`[DockerInventoryBroadcastService] NOTIFY payload missing required field 'host': ${JSON.stringify(payload)}`);
  }
  if (typeof containerId !== 'string' || !containerId) {
    throw new Error(`[DockerInventoryBroadcastService] NOTIFY payload missing required field 'container_id': ${JSON.stringify(payload)}`);
  }
  if (typeof eventType !== 'string' || !eventType) {
    throw new Error(`[DockerInventoryBroadcastService] NOTIFY payload missing required field 'event_type': ${JSON.stringify(payload)}`);
  }
  if (typeof at !== 'string' || !at) {
    throw new Error(`[DockerInventoryBroadcastService] NOTIFY payload missing required field 'at': ${JSON.stringify(payload)}`);
  }

  // The trigger sends 'ports', NULL when it dropped ports for the size guard; that must stay
  // absent (not []) so the client's mergeUpsert falls back to the previously known ports.
  const ports = Array.isArray(payload.ports)
    ? (payload.ports as DockerInventorySnapshotContainer['ports'])
    : undefined;

  return {
    host,
    containerId,
    name: (payload.name as string | null) ?? '',
    image: (payload.image as string | null) ?? '',
    imageDigest: (payload.image_digest as string | null) ?? null,
    state: (payload.state as DockerInventorySnapshotContainer['state'] | null) ?? 'unknown',
    composeProject: (payload.compose_project as string | null) ?? null,
    serviceKey: (payload.service_key as string | null) ?? '',
    startedAt: payload.started_at ? new Date(payload.started_at as string) : null,
    finishedAt: payload.finished_at ? new Date(payload.finished_at as string) : null,
    exitCode: (payload.exit_code as number | null) ?? null,
    ports,
    updatedAt: new Date(at),
  };
}

async function defaultLoadSnapshot(): Promise<DockerInventorySnapshotContainer[]> {
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  const repo = new DockerContainerEventRepository(await getServerPool());
  const rows = await repo.getCurrentSnapshot();
  return rows
    .filter((row): row is DockerContainerEventUpsertRow => row.eventType === 'upsert')
    .map(rowToInventory);
}

async function defaultLoadLabelsAndMounts(host: string, containerId: string, at: Date): Promise<ContainerLabelsAndMounts | null> {
  const { DockerContainerEventRepository } = await import(
    '@/lib/database/repositories/docker-container-event-repository'
  );
  return await new DockerContainerEventRepository(await getServerPool()).getLabelsAndMounts(host, containerId, at);
}

export interface DockerInventoryBroadcastServiceDeps {
  connect?: () => Promise<ListenerConnection>;
  loadSnapshot?: () => Promise<DockerInventorySnapshotContainer[]>;
  loadLabelsAndMounts?: typeof defaultLoadLabelsAndMounts;
}

/**
 * Forwards each 'docker_container_change' NOTIFY as an upsert or destroy without waiting for the database. The
 * payload has no labels and mounts, so for a container that was not in the last full inventory they are read once
 * and follow in a second upsert. A subscriber gets the full inventory when it subscribes and again after each
 * (re)LISTEN, so a change made while the database connection was down still reaches an open page.
 * Listens from the first subscribe until the last unsubscribe.
 */
export class DockerInventoryBroadcastService {
  private readonly subscribers = new HeldSubscribers<DockerInventoryBroadcastEvent>(SERVICE_NAME);
  private listening: AbortController | null = null;
  private listener: PgListener | null = null;
  private listened = false;
  private readonly sentWithLabels = new Set<string>();
  /** The newest state of each container whose labels and mounts are being read. */
  private readonly readingLabels = new Map<string, DockerInventoryUpdateContainer>();
  private readonly connect: () => Promise<ListenerConnection>;
  private readonly loadSnapshot: () => Promise<DockerInventorySnapshotContainer[]>;
  private readonly loadLabelsAndMounts: typeof defaultLoadLabelsAndMounts;

  constructor(deps: DockerInventoryBroadcastServiceDeps = {}) {
    this.connect = deps.connect ?? connectServerListener;
    this.loadSnapshot = deps.loadSnapshot ?? defaultLoadSnapshot;
    this.loadLabelsAndMounts = deps.loadLabelsAndMounts ?? defaultLoadLabelsAndMounts;
  }

  subscribe(callback: InventoryBroadcastCallback): () => void {
    const subscriber = this.subscribers.add(callback, undefined);
    if (this.listening === null) this.startListening();
    else if (this.listened) {
      this.sendInit([subscriber]).catch((err: unknown) => {
        console.debug(`[${SERVICE_NAME}] Failed to load the inventory for a new subscriber, resyncing:`, err);
        this.listener?.requestResync();
      });
    }

    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0) this.stopListening();
    };
  }

  stop(): Promise<void> {
    this.stopListening();
    this.subscribers.clear();
    return Promise.resolve();
  }

  private startListening(): void {
    const controller = new AbortController();
    this.listening = controller;
    this.listened = false;
    this.listener = listenWithReconnect({
      name: SERVICE_NAME,
      channels: [DOCKER_CONTAINER_CHANNEL],
      connect: this.connect,
      onNotification: (_channel, payload) => this.handleNotify(payload),
      onListening: async () => {
        if (this.listening !== controller) return;
        this.listened = true;
        await this.subscribers.sendState(this.subscribers.all(), async () => {
          const containers = await this.loadSnapshot();
          for (const c of containers) this.sentWithLabels.add(`${c.host}/${c.containerId}`);
          return { type: 'init', containers };
        });
      },
      signal: controller.signal,
    });
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
    this.listener = null;
    this.listened = false;
    this.sentWithLabels.clear();
    this.readingLabels.clear();
  }

  private sendInit(targets: HeldSubscriber<DockerInventoryBroadcastEvent, void>[]): Promise<void> {
    return this.subscribers.sendState(targets, async () => ({ type: 'init', containers: await this.loadSnapshot() }));
  }

  private async sendLabelsAndMounts(key: string, container: DockerInventoryUpdateContainer): Promise<void> {
    const reading = this.readingLabels.has(key);
    this.readingLabels.set(key, container);
    if (reading) return;
    const run = this.listening;
    let read: ContainerLabelsAndMounts | null;
    try {
      read = await this.loadLabelsAndMounts(container.host, container.containerId, container.updatedAt);
    } catch (err) {
      if (this.listening !== run) return;
      this.readingLabels.delete(key);
      console.error(`[${SERVICE_NAME}] Failed to load the labels of ${key}, loading the full inventory instead:`, err);
      this.listener?.requestResync();
      return;
    }
    if (this.listening !== run) return;
    const newest = this.readingLabels.get(key);
    this.readingLabels.delete(key);
    if (!newest || !read) return;
    this.sentWithLabels.add(key);
    this.subscribers.send({ type: 'upsert', container: { ...newest, labels: read.labels, mounts: read.mounts } });
  }

  private handleNotify(payload?: string): void {
    if (!payload) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      console.error('[DockerInventoryBroadcastService] Malformed NOTIFY payload, skipping:', payload);
      return;
    }

    try {
      const eventType = parsed.event_type as string;
      let candidate: DockerInventoryBroadcastEvent | null = null;

      if (eventType === 'upsert') {
        const container = notifyPayloadToInventory(parsed);
        candidate = { type: 'upsert', container };
      } else if (eventType === 'destroy') {
        const host = parsed.host as string;
        const containerId = parsed.container_id as string;
        const at = new Date(parsed.at as string);
        candidate = { type: 'destroy', host, containerId, at };
      } else {
        // Unknown event_type: drop silently; NOTIFY channel is tightly scoped.
        return;
      }

      // Validate before fan-out: a malformed payload must never reach subscribers.
      const result = zDockerInventoryBroadcastEvent.safeParse(candidate);
      if (!result.success) {
        console.error(
          '[DockerInventoryBroadcastService] NOTIFY payload failed schema validation, dropping:',
          result.error.issues,
        );
        return;
      }

      const event = result.data;
      this.subscribers.send(event);
      if (event.type === 'upsert') {
        const key = `${event.container.host}/${event.container.containerId}`;
        if (!this.sentWithLabels.has(key)) void this.sendLabelsAndMounts(key, event.container);
      } else if (event.type === 'destroy') {
        const key = `${event.host}/${event.containerId}`;
        this.sentWithLabels.delete(key);
        this.readingLabels.delete(key);
      }
    } catch (err) {
      console.error('[DockerInventoryBroadcastService] Failed to process NOTIFY payload:', err);
    }
  }
}

export const dockerInventoryBroadcastService = new DockerInventoryBroadcastService();
