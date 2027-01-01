import type { DockerInventorySnapshotContainer, DockerInventoryBroadcastEvent } from '@/types/docker-inventory';
import { zDockerInventoryBroadcastEvent } from '@/types/docker-inventory';
import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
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
 * Convert a raw NOTIFY payload to DockerInventorySnapshotContainer.
 * Validates required fields and throws a descriptive error if they are missing.
 */
export function notifyPayloadToInventory(payload: Record<string, unknown>): DockerInventorySnapshotContainer {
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
    labels: {},
    ports: ports as DockerInventorySnapshotContainer['ports'],
    mounts: [],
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

export interface DockerInventoryBroadcastServiceDeps {
  connect?: () => Promise<ListenerConnection>;
  loadSnapshot?: () => Promise<DockerInventorySnapshotContainer[]>;
}

/**
 * Forwards each 'docker_container_change' NOTIFY as an upsert or destroy without a database read (the payload
 * carries the event minus labels and mounts). A subscriber gets the full inventory when it subscribes and again after
 * each (re)LISTEN, so a change made while the database connection was down still reaches an open page. A container that
 * was not in the last full inventory asks for a new one, or open pages would never learn its labels and mounts.
 * Listens from the first subscribe until the last unsubscribe.
 */
export class DockerInventoryBroadcastService {
  private readonly subscribers = new HeldSubscribers<DockerInventoryBroadcastEvent>(SERVICE_NAME);
  private listening: AbortController | null = null;
  private listener: PgListener | null = null;
  private listened = false;
  private sentInFull = new Set<string>();
  private readonly connect: () => Promise<ListenerConnection>;
  private readonly loadSnapshot: () => Promise<DockerInventorySnapshotContainer[]>;

  constructor(deps: DockerInventoryBroadcastServiceDeps = {}) {
    this.connect = deps.connect ?? connectServerListener;
    this.loadSnapshot = deps.loadSnapshot ?? defaultLoadSnapshot;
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
          this.sentInFull = new Set(containers.map((c) => `${c.host}/${c.containerId}`));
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
  }

  private sendInit(targets: HeldSubscriber<DockerInventoryBroadcastEvent, void>[]): Promise<void> {
    return this.subscribers.sendState(targets, async () => ({ type: 'init', containers: await this.loadSnapshot() }));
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

      this.subscribers.send(result.data);
      if (result.data.type === 'upsert') {
        const { host, containerId } = result.data.container;
        if (!this.sentInFull.has(`${host}/${containerId}`)) this.listener?.requestResync();
      }
    } catch (err) {
      console.error('[DockerInventoryBroadcastService] Failed to process NOTIFY payload:', err);
    }
  }
}

export const dockerInventoryBroadcastService = new DockerInventoryBroadcastService();
