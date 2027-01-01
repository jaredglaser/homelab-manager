import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { StackStatusBroadcastService } from '../stack-status-broadcast-service';
import type { StackBroadcastEvent } from '../stack-status-broadcast-service';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';
import * as pgListener from '@/lib/database/pg-listener';
import type { ListenerConnection } from '@/lib/database/pg-listener';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { mockModule } from '@/lib/test/mock-module';

interface MockPoolClient {
  connection: ListenerConnection;
  readonly issuedQueries: string[];
  readonly released: boolean;
  readonly notificationHandlers: string[];
  emit: (event: 'notification' | 'error', arg: unknown) => void;
}

function createMockPoolClient(): MockPoolClient {
  const fake = fakeListenerConnection();
  return {
    connection: fake.connection,
    get issuedQueries() {
      return fake.query.mock.calls.map(([sql]) => sql);
    },
    get released() {
      return fake.close.mock.calls.length > 0;
    },
    get notificationHandlers() {
      return fake.listened();
    },
    emit(event, arg) {
      if (event === 'notification') {
        const { channel, payload } = arg as { channel: string; payload?: string };
        fake.notify(channel, payload);
      } else {
        fake.fail(arg as Error);
      }
    },
  };
}

function skipBackoff(): { mockRestore: () => void } {
  return spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
}

const composeContainer1: DockerInventorySnapshotContainer = {
  host: 'server1',
  containerId: 'abc123',
  name: 'plex',
  image: 'plexinc/pms-docker:latest',
  imageDigest: null,
  state: 'running',
  composeProject: 'media',
  serviceKey: 'media/plex',
  startedAt: new Date('2026-04-16T10:00:00Z'),
  finishedAt: null,
  exitCode: null,
  labels: { 'com.docker.compose.project': 'media' },
  ports: [],
  mounts: [],
  updatedAt: new Date('2026-04-16T10:00:00Z'),
};

const composeContainer2: DockerInventorySnapshotContainer = {
  host: 'server1',
  containerId: 'def456',
  name: 'sonarr',
  image: 'linuxserver/sonarr:latest',
  imageDigest: null,
  state: 'running',
  composeProject: 'media',
  serviceKey: 'media/sonarr',
  startedAt: new Date('2026-04-16T10:01:00Z'),
  finishedAt: null,
  exitCode: null,
  labels: { 'com.docker.compose.project': 'media' },
  ports: [],
  mounts: [],
  updatedAt: new Date('2026-04-16T10:01:00Z'),
};

/** A container with no compose project; should always be excluded from stack output. */
const nonComposeContainer: DockerInventorySnapshotContainer = {
  host: 'server1',
  containerId: 'standalone999',
  name: 'traefik',
  image: 'traefik:latest',
  imageDigest: null,
  state: 'running',
  composeProject: null,
  serviceKey: '',
  startedAt: new Date('2026-04-16T09:00:00Z'),
  finishedAt: null,
  exitCode: null,
  labels: {},
  ports: [],
  mounts: [],
  updatedAt: new Date('2026-04-16T09:00:00Z'),
};

const otherStackContainer: DockerInventorySnapshotContainer = {
  host: 'server1',
  containerId: 'proxy111',
  name: 'nginx',
  image: 'nginx:alpine',
  imageDigest: null,
  state: 'running',
  composeProject: 'proxy',
  serviceKey: 'proxy/nginx',
  startedAt: new Date('2026-04-16T08:00:00Z'),
  finishedAt: null,
  exitCode: null,
  labels: { 'com.docker.compose.project': 'proxy' },
  ports: [],
  mounts: [],
  updatedAt: new Date('2026-04-16T08:00:00Z'),
};

function collectStatus(into: StackBroadcastEvent[]): (event: StackBroadcastEvent) => void {
  return (event) => {
    if (event.type === 'status') into.push(event);
  };
}

describe('StackStatusBroadcastService', () => {
  let poolClient: MockPoolClient;
  let loadSnapshotFn: ReturnType<typeof mock>;
  let service: StackStatusBroadcastService;

  beforeEach(() => {
    poolClient = createMockPoolClient();
    loadSnapshotFn = mock(async () => [composeContainer1, nonComposeContainer]);

    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: loadSnapshotFn as () => Promise<DockerInventorySnapshotContainer[]>,
    });
  });

  afterEach(async () => {
    await service.stop();
  });

  it('sends init with only compose rows grouped by (host, stack)', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe(collectStatus(received));
    await waitForCondition(() => received.length > 0);

    expect(received).toHaveLength(1);
    const init = received[0];
    expect(init.type).toBe('status');
    if (init.type === 'status') {
      expect(init.entries).toHaveLength(1);
      expect(init.entries[0].stack).toBe('media');
      expect(init.entries[0].host).toBe('server1');
      expect(init.entries[0].containers).toHaveLength(1);
      expect(init.entries[0].containers[0].id).toBe('abc123');
    }
  });

  it('groups multiple containers from same stack into one entry', async () => {
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [composeContainer1, composeContainer2],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    expect(init.type).toBe('status');
    if (init.type === 'status') {
      expect(init.entries).toHaveLength(1);
      expect(init.entries[0].containers).toHaveLength(2);
    }
  });

  it('groups containers from different stacks into separate entries', async () => {
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [composeContainer1, otherStackContainer],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    expect(init.type).toBe('status');
    if (init.type === 'status') {
      expect(init.entries).toHaveLength(2);
      const stacks = init.entries.map((e) => e.stack).sort();
      expect(stacks).toEqual(['media', 'proxy']);
    }
  });

  it('excludes non-compose containers from init payload', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      const allIds = init.entries.flatMap((e) => e.containers.map((c) => c.id));
      expect(allIds).not.toContain('standalone999');
    }
  });

  it('does not send init to subscriber that unsubscribed before snapshot resolved', async () => {
    let resolveSnapshot!: (v: DockerInventorySnapshotContainer[]) => void;
    const slowSnapshot = new Promise<DockerInventorySnapshotContainer[]>((r) => { resolveSnapshot = r; });
    const slowService = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: () => slowSnapshot,
    });

    const received: StackBroadcastEvent[] = [];
    const unsub = slowService.subscribe((e) => received.push(e));
    // unsub() runs before sendInit() awaits the snapshot; await it only so pending work settles before stop().
    unsub();
    resolveSnapshot([composeContainer1]);
    await slowSnapshot;

    expect(received).toHaveLength(0);
    await slowService.stop();
  });

  it('issues LISTEN for both docker_container_change and deploy_change', async () => {
    service.subscribe(() => {});
    await waitForCondition(() => poolClient.issuedQueries.includes('LISTEN deploy_change'));

    expect(poolClient.issuedQueries).toContain('LISTEN docker_container_change');
    expect(poolClient.issuedQueries).toContain('LISTEN deploy_change');
  });

  it('broadcasts stack status update when compose container upserted', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const notifyPayload = JSON.stringify({
      at: '2026-04-16T11:00:00Z',
      host: 'server1',
      container_id: 'abc123',
      event_type: 'upsert',
      state: 'exited',
      name: 'plex',
      image: 'plexinc/pms-docker:latest',
      imageDigest: null,
      compose_project: 'media',
      service_key: 'media/plex',
      started_at: null,
      finished_at: '2026-04-16T11:00:00Z',
      exit_code: 0,
    });

    // handleContainerChange runs synchronously, so emit() has already broadcast by the time it returns.
    poolClient.emit('notification', { channel: 'docker_container_change', payload: notifyPayload });

    expect(received.length).toBeGreaterThanOrEqual(2);
    const statusEvent = received.find((e, i) => i > 0 && e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }> | undefined;
    expect(statusEvent).toBeDefined();
    if (statusEvent) {
      expect(statusEvent.entries).toHaveLength(1);
      expect(statusEvent.entries[0].stack).toBe('media');
      expect(statusEvent.entries[0].containers[0].status).toBe('exited');
    }
  });

  it('ignores upsert of non-compose container (null compose_project)', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const countBefore = received.length;

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'standalone999',
        event_type: 'upsert',
        state: 'running',
        name: 'traefik',
        image: 'traefik:latest',
        imageDigest: null,
        compose_project: null,
        service_key: '',
        started_at: null,
        finished_at: null,
        exit_code: null,
      }),
    });

    expect(received.length).toBe(countBefore);
  });

  it('broadcasts updated stack snapshot with container removed on destroy', async () => {
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [composeContainer1, composeContainer2],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T12:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        compose_project: 'media',
        service_key: null,
        started_at: null,
        finished_at: null,
        exit_code: null,
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    expect(lastStatus).toBeDefined();
    expect(lastStatus.entries[0].containers).toHaveLength(1);
    expect(lastStatus.entries[0].containers[0].id).toBe('def456');
  });

  it('broadcasts empty containers array when last container in stack is destroyed', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T12:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        compose_project: 'media',
        service_key: null,
        started_at: null,
        finished_at: null,
        exit_code: null,
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    expect(lastStatus).toBeDefined();
    expect(lastStatus.entries[0].containers).toHaveLength(0);
  });

  it('forwards deploy_change NOTIFY as deploy_changed event', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({ type: 'deploy_changed', stack: 'media', host: 'server1' }),
    });

    const deployEvent = received.find((e) => e.type === 'deploy_changed');
    expect(deployEvent).toBeDefined();
    if (deployEvent?.type === 'deploy_changed') {
      expect(deployEvent.stack).toBe('media');
      expect(deployEvent.host).toBe('server1');
      expect(deployEvent.outcome).toBeUndefined();
    }
  });

  it('forwards a nested outcome object from an enriched deploy_change NOTIFY', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({
        type: 'deploy_changed',
        stack: 'media',
        host: 'server1',
        outcome: {
          deployId: 42,
          status: 'failed',
          action: 'deploy',
          trigger: 'git_push',
          message: 'agent unreachable',
        },
      }),
    });

    const deployEvent = received.find((e) => e.type === 'deploy_changed');
    expect(deployEvent).toBeDefined();
    if (deployEvent?.type === 'deploy_changed') {
      expect(deployEvent.outcome).toEqual({
        deployId: 42,
        status: 'failed',
        action: 'deploy',
        trigger: 'git_push',
        message: 'agent unreachable',
      });
    }
  });

  it('drops an outcome object missing a required field instead of forwarding it partially', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({
        type: 'deploy_changed',
        stack: 'media',
        host: 'server1',
        outcome: { deployId: 42, status: 'failed', action: 'deploy' },
      }),
    });

    const deployEvent = received.find((e) => e.type === 'deploy_changed');
    expect(deployEvent).toBeDefined();
    if (deployEvent?.type === 'deploy_changed') {
      expect(deployEvent.outcome).toBeUndefined();
    }
  });

  it('drops an outcome with an invalid enum value but still forwards the frame', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({
        type: 'deploy_changed',
        stack: 'media',
        host: 'server1',
        outcome: { deployId: 42, status: 'bogus', action: 'deploy', trigger: 'ui' },
      }),
    });

    const deployEvent = received.find((e) => e.type === 'deploy_changed');
    expect(deployEvent).toBeDefined();
    if (deployEvent?.type === 'deploy_changed') {
      expect(deployEvent.outcome).toBeUndefined();
    }
  });

  it('drops an outcome with a non-positive deployId', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({
        type: 'deploy_changed',
        stack: 'media',
        host: 'server1',
        outcome: { deployId: 0, status: 'succeeded', action: 'deploy', trigger: 'ui' },
      }),
    });

    const deployEvent = received.find((e) => e.type === 'deploy_changed');
    expect(deployEvent).toBeDefined();
    if (deployEvent?.type === 'deploy_changed') {
      expect(deployEvent.outcome).toBeUndefined();
    }
  });

  it('swallows malformed deploy_change payload without crashing', async () => {
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const countBefore = received.length;
    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: 'not-valid-json{{{',
    });

    expect(received.length).toBe(countBefore);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('swallows malformed docker_container_change payload without crashing', async () => {
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const countBefore = received.length;
    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: 'not-valid-json{{{',
    });

    expect(received.length).toBe(countBefore);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it('auto-starts on first subscriber and auto-stops on last unsubscribe', async () => {
    const unsub = service.subscribe(() => {});
    await waitForCondition(() => poolClient.notificationHandlers.length > 0);

    expect(poolClient.released).toBe(false);
    // cleanupListenerClient() releases synchronously; no wait needed.
    unsub();
    expect(poolClient.released).toBe(true);
  });

  it('keeps listening when one of multiple subscribers unsubscribes', async () => {
    const unsub1 = service.subscribe(() => {});
    const unsub2 = service.subscribe(() => {});
    await waitForCondition(() => poolClient.notificationHandlers.length > 0);

    unsub1();
    expect(poolClient.released).toBe(false);

    unsub2();
    expect(poolClient.released).toBe(true);
  });

  it('ignores notifications on unrecognized channels', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const countBefore = received.length;
    poolClient.emit('notification', {
      channel: 'some_other_channel',
      payload: JSON.stringify({ event_type: 'upsert' }),
    });

    expect(received.length).toBe(countBefore);
  });

  it('broadcasts to multiple subscribers independently', async () => {
    const received1: StackBroadcastEvent[] = [];
    const received2: StackBroadcastEvent[] = [];

    service.subscribe((e) => received1.push(e));
    service.subscribe((e) => received2.push(e));
    await waitForCondition(() => received1.length > 0 && received2.length > 0);

    poolClient.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({ type: 'deploy_changed', stack: 'media', host: 'server1' }),
    });

    expect(received1.filter((e) => e.type === 'deploy_changed')).toHaveLength(1);
    expect(received2.filter((e) => e.type === 'deploy_changed')).toHaveLength(1);
  });

  it('sets updated_at to the most recent container updatedAt in the group', async () => {
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [composeContainer1, composeContainer2],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      // composeContainer2.updatedAt (10:01) > composeContainer1.updatedAt (10:00)
      expect(init.entries[0].updated_at).toBe('2026-04-16T10:01:00.000Z');
    }
  });

  it('produces StackStatusRow with correct container fields', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      const container = init.entries[0].containers[0];
      expect(container.id).toBe('abc123');
      expect(container.name).toBe('plex');
      expect(container.status).toBe('running');
      expect(container.image).toBe('plexinc/pms-docker:latest');
      // serviceKey is "media/plex"; service should be the bare service name for docker compose
      expect(container.service).toBe('plex');
    }
  });

  it('toStackContainer: serviceKey without slash maps service to the bare key', async () => {
    const noPrefixService = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [
        {
          ...composeContainer1,
          serviceKey: 'plex', // no slash: already the bare service name
        },
      ],
    });

    const received: StackBroadcastEvent[] = [];
    noPrefixService.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      expect(init.entries[0].containers[0].service).toBe('plex');
    }
    await noPrefixService.stop();
  });

  it('toStackContainer: empty string serviceKey is normalized to null', async () => {
    const emptyKeyService = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [
        {
          ...composeContainer1,
          serviceKey: '',
        },
      ],
    });

    const received: StackBroadcastEvent[] = [];
    emptyKeyService.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      expect(init.entries[0].containers[0].service).toBeNull();
    }
    await emptyKeyService.stop();
  });

  it('toStackContainer: trailing-slash serviceKey ("media/") normalizes service to null', async () => {
    // "media/" splits to ["media", ""], and "" is falsy — must normalize to null, not "".
    const trailingSlashService = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [
        {
          ...composeContainer1,
          serviceKey: 'media/',
        },
      ],
    });

    const received: StackBroadcastEvent[] = [];
    trailingSlashService.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0];
    if (init.type === 'status') {
      expect(init.entries[0].containers[0].service).toBeNull();
    }
    await trailingSlashService.stop();
  });

  it('updated_at is an ISO string', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0] as Extract<StackBroadcastEvent, { type: 'status' }>;
    expect(typeof init.entries[0].updated_at).toBe('string');
    expect(init.entries[0].updated_at).toBe('2026-04-16T10:00:00.000Z');
  });

  it('broadcasts empty-stack destroy with event at timestamp as ISO string', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T12:34:56Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        compose_project: 'media',
        service_key: null,
        started_at: null,
        finished_at: null,
        exit_code: null,
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    expect(lastStatus).toBeDefined();
    expect(lastStatus.entries[0].containers).toHaveLength(0);
    expect(lastStatus.entries[0].updated_at).toBe('2026-04-16T12:34:56.000Z');
  });

  it('destroy NOTIFY with null compose_project removes container from stack and broadcasts', async () => {
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [composeContainer1],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    // Real Docker destroy events carry labels: {} so compose_project is null,
    // so removal must still find the container via its in-memory stack entry.
    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T13:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'destroy',
        state: null,
        name: null,
        image: null,
        compose_project: null,
        service_key: null,
        started_at: null,
        finished_at: null,
        exit_code: null,
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    expect(statusEvents.length).toBeGreaterThanOrEqual(2);
    const lastStatus = statusEvents[statusEvents.length - 1];
    expect(lastStatus).toBeDefined();
    expect(lastStatus.entries[0].containers).toHaveLength(0);
  });

  it('continues broadcasting to other subscribers when one subscriber throws', async () => {
    const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});

    const received2: StackBroadcastEvent[] = [];
    service.subscribe(() => {
      throw new Error('subscriber 1 is broken');
    });
    service.subscribe((e) => received2.push(e));
    await waitForCondition(() => received2.length > 0);

    received2.length = 0;

    // Stack state is already seeded, so sendInit() for this subscriber builds from memory synchronously.
    service.subscribe(() => {});

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'upsert',
        state: 'exited',
        name: 'plex',
        image: 'plexinc/pms-docker:latest',
        imageDigest: null,
        compose_project: 'media',
        service_key: 'media/plex',
        started_at: null,
        finished_at: '2026-04-16T11:00:00Z',
        exit_code: 0,
      }),
    });

    const statusEvents = received2.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    expect(statusEvents.length).toBeGreaterThanOrEqual(1);
    expect(statusEvents[0].entries[0].stack).toBe('media');

    expect(consoleSpy).toHaveBeenCalled();

    consoleSpy.mockRestore();
  });

  it('carries ports and mounts from the init snapshot into stack entries', async () => {
    const containerWithPortsAndMounts: DockerInventorySnapshotContainer = {
      ...composeContainer1,
      ports: [{ containerPort: 80, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 }],
      mounts: [{ type: 'bind', source: '/data/plex', destination: '/config', rw: true }],
    };
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [containerWithPortsAndMounts],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    const init = received[0] as Extract<StackBroadcastEvent, { type: 'status' }>;
    const container = init.entries[0].containers[0];
    expect(container.ports).toEqual(containerWithPortsAndMounts.ports);
    expect(container.mounts).toEqual(containerWithPortsAndMounts.mounts);
  });

  it('a NOTIFY upsert with ports updates ports and preserves the previous mounts', async () => {
    const seeded: DockerInventorySnapshotContainer = {
      ...composeContainer1,
      ports: [{ containerPort: 80, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 }],
      mounts: [{ type: 'bind', source: '/data/plex', destination: '/config', rw: true }],
    };
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [seeded],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'upsert',
        state: 'running',
        name: 'plex',
        image: 'plexinc/pms-docker:latest',
        imageDigest: null,
        compose_project: 'media',
        service_key: 'media/plex',
        started_at: null,
        finished_at: null,
        exit_code: null,
        ports: [{ containerPort: 443, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8443 }],
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    const container = lastStatus.entries[0].containers[0];
    expect(container.ports).toEqual([{ containerPort: 443, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8443 }]);
    expect(container.mounts).toEqual(seeded.mounts);
  });

  it('a NOTIFY upsert without a ports field preserves both ports and mounts', async () => {
    const seeded: DockerInventorySnapshotContainer = {
      ...composeContainer1,
      ports: [{ containerPort: 80, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 }],
      mounts: [{ type: 'bind', source: '/data/plex', destination: '/config', rw: true }],
    };
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [seeded],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'upsert',
        state: 'running',
        name: 'plex',
        image: 'plexinc/pms-docker:latest',
        imageDigest: null,
        compose_project: 'media',
        service_key: 'media/plex',
        started_at: null,
        finished_at: null,
        exit_code: null,
        // no ports field: simulates an older worker payload predating migration 026
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    const container = lastStatus.entries[0].containers[0];
    expect(container.ports).toEqual(seeded.ports);
    expect(container.mounts).toEqual(seeded.mounts);
  });

  it('a NOTIFY upsert with ports: null preserves the previous entry\'s ports', async () => {
    const seeded: DockerInventorySnapshotContainer = {
      ...composeContainer1,
      ports: [{ containerPort: 80, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 }],
      mounts: [{ type: 'bind', source: '/data/plex', destination: '/config', rw: true }],
    };
    service = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => [seeded],
    });

    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'upsert',
        state: 'running',
        name: 'plex',
        image: 'plexinc/pms-docker:latest',
        imageDigest: null,
        compose_project: 'media',
        service_key: 'media/plex',
        started_at: null,
        finished_at: null,
        exit_code: null,
        ports: null, // size guard: NOTIFY payload exceeded the 8kB cap and dropped ports
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    const container = lastStatus.entries[0].containers[0];
    expect(container.ports).toEqual(seeded.ports);
    expect(container.mounts).toEqual(seeded.mounts);
  });

  it('a brand-new container via NOTIFY (no previous entry) gets the payload ports and empty mounts', async () => {
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length > 0);

    poolClient.emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T11:00:00Z',
        host: 'server1',
        container_id: 'newcontainer1',
        event_type: 'upsert',
        state: 'running',
        name: 'radarr',
        image: 'linuxserver/radarr:latest',
        imageDigest: null,
        compose_project: 'media',
        service_key: 'media/radarr',
        started_at: '2026-04-16T11:00:00Z',
        finished_at: null,
        exit_code: null,
        ports: [{ containerPort: 7878, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 7878 }],
      }),
    });

    const statusEvents = received.filter((e) => e.type === 'status') as Extract<StackBroadcastEvent, { type: 'status' }>[];
    const lastStatus = statusEvents[statusEvents.length - 1];
    const container = lastStatus.entries[0].containers.find((c) => c.id === 'newcontainer1');
    expect(container).toBeDefined();
    expect(container?.ports).toEqual([{ containerPort: 7878, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 7878 }]);
    expect(container?.mounts).toEqual([]);
  });

  it('sends every stack after it listens again, and empties a stack that went away meanwhile', async () => {
    const timers = skipBackoff();
    const connections = [createMockPoolClient(), createMockPoolClient()];
    let snapshot = [composeContainer1, otherStackContainer];
    const reconnecting = new StackStatusBroadcastService({
      connect: async () => connections[connections.findIndex((c) => c.issuedQueries.length === 0)].connection,
      loadSnapshot: async () => snapshot,
    });
    const received: StackBroadcastEvent[] = [];
    reconnecting.subscribe(collectStatus(received));
    await waitForCondition(() => received.length === 1);

    const stopped = { ...composeContainer1, state: 'exited' as const, updatedAt: new Date('2026-04-16T12:00:00Z') };
    snapshot = [stopped];
    connections[0].emit('error', new Error('terminating connection due to administrator command'));
    await waitForCondition(() => received.length === 2);

    const after = received[1];
    if (after.type !== 'status') throw new Error('expected a status');
    expect(after.entries.map((e) => [e.stack, e.containers.map((c) => c.status)])).toEqual([
      ['media', ['exited']],
      ['proxy', []],
    ]);
    timers.mockRestore();
    await reconnecting.stop();
  });

  it('reports missed deploys after the first load, to a page that joins later, and after it listens again', async () => {
    const timers = skipBackoff();
    const connections = [createMockPoolClient(), createMockPoolClient()];
    const reconnecting = new StackStatusBroadcastService({
      connect: async () => connections[connections.findIndex((c) => c.issuedQueries.length === 0)].connection,
      loadSnapshot: async () => [composeContainer1],
    });
    const first: string[] = [];
    const later: string[] = [];
    reconnecting.subscribe((e) => first.push(e.type));
    await waitForCondition(() => first.length === 2);
    reconnecting.subscribe((e) => later.push(e.type));
    expect(first).toEqual(['status', 'deploys_missed']);
    expect(later).toEqual(['status', 'deploys_missed']);

    connections[0].emit('error', new Error('connection lost'));
    await waitForCondition(() => later.length === 4);
    expect(first.slice(2)).toEqual(['status', 'deploys_missed']);
    expect(later.slice(2)).toEqual(['status', 'deploys_missed']);
    timers.mockRestore();
    await reconnecting.stop();
  });

  it('applies a change that arrives during the reload on top of the reloaded stacks', async () => {
    const timers = skipBackoff();
    const connections = [createMockPoolClient(), createMockPoolClient()];
    const loads: ((containers: DockerInventorySnapshotContainer[]) => void)[] = [];
    const reconnecting = new StackStatusBroadcastService({
      connect: async () => connections[connections.findIndex((c) => c.issuedQueries.length === 0)].connection,
      loadSnapshot: () => new Promise((resolve) => loads.push(resolve)),
    });
    const received: StackBroadcastEvent[] = [];
    reconnecting.subscribe(collectStatus(received));
    await waitForCondition(() => loads.length === 1);
    loads[0]([composeContainer1]);
    await waitForCondition(() => received.length === 1);

    connections[0].emit('error', new Error('connection lost'));
    await waitForCondition(() => loads.length === 2);
    connections[1].emit('notification', {
      channel: 'docker_container_change',
      payload: JSON.stringify({
        at: '2026-04-16T12:00:00Z',
        host: 'server1',
        container_id: 'abc123',
        event_type: 'upsert',
        state: 'exited',
        name: 'plex',
        image: 'plexinc/pms-docker:latest',
        compose_project: 'media',
        service_key: 'media/plex',
        started_at: null,
        finished_at: null,
        exit_code: 0,
      }),
    });
    loads[1]([composeContainer1]);
    await waitForCondition(() => received.length === 3);

    const after = received[2];
    if (after.type !== 'status') throw new Error('expected a status');
    expect(after.entries.map((e) => e.containers.map((c) => c.status))).toEqual([['exited']]);
    timers.mockRestore();
    await reconnecting.stop();
  });

  it('listens on both channels before it loads the stacks', async () => {
    let queriesAtLoad: string[] | null = null;
    const ordered = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => {
        queriesAtLoad = [...poolClient.issuedQueries];
        return [composeContainer1];
      },
    });
    ordered.subscribe(() => undefined);
    await waitForCondition(() => queriesAtLoad !== null);

    expect(queriesAtLoad!).toEqual(['LISTEN docker_container_change', 'LISTEN deploy_change']);
    await ordered.stop();
  });

  it('retries a failed load while listening and sends the stacks to every subscriber', async () => {
    const timers = skipBackoff();
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const debug = spyOn(console, 'debug').mockImplementation(() => undefined);
    let loads = 0;
    const retrying = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => {
        loads++;
        if (loads === 1) throw new Error('timeout exceeded when trying to connect');
        return [composeContainer1];
      },
    });
    const received: StackBroadcastEvent[] = [];
    retrying.subscribe(collectStatus(received));
    await waitForCondition(() => received.length === 1);

    expect(loads).toBe(2);
    expect(received[0].type === 'status' && received[0].entries.map((e) => e.stack)).toEqual(['media']);
    timers.mockRestore();
    errors.mockRestore();
    debug.mockRestore();
    await retrying.stop();
  });

  it('loads the stacks again for a subscriber that joins after a failed load, without waiting out the backoff', async () => {
    const backoffs: number[] = [];
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms >= 500) backoffs.push(ms);
      else queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const debug = spyOn(console, 'debug').mockImplementation(() => undefined);
    let loads = 0;
    const recovering = new StackStatusBroadcastService({
      connect: async () => poolClient.connection,
      loadSnapshot: async () => {
        loads++;
        if (loads === 1) throw new Error('timeout exceeded when trying to connect');
        return [composeContainer1];
      },
    });
    recovering.subscribe(() => undefined);
    await waitForCondition(() => backoffs.length === 1);
    const later: StackBroadcastEvent[] = [];
    recovering.subscribe(collectStatus(later));
    await waitForCondition(() => later.length === 1);

    expect(loads).toBe(2);
    expect(later[0].type === 'status' && later[0].entries.map((e) => e.stack)).toEqual(['media']);
    timers.mockRestore();
    errors.mockRestore();
    debug.mockRestore();
    await recovering.stop();
  });

  it('asks for no second load for a subscriber that joins while the retried load is running', async () => {
    const backoffs: number[] = [];
    const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== undefined && ms >= 500) backoffs.push(ms);
      else queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const debug = spyOn(console, 'debug').mockImplementation(() => undefined);
    const resyncRequests: string[] = [];
    const listenWithReconnect = pgListener.listenWithReconnect;
    const listen = spyOn(pgListener, 'listenWithReconnect').mockImplementation((options) => {
      const listener = listenWithReconnect(options);
      return {
        ...listener,
        requestResync: () => {
          resyncRequests.push('requested');
          listener.requestResync();
        },
      };
    });
    let loads = 0;
    let release: (() => void) | undefined;
    const recovering = new StackStatusBroadcastService({
      connect: () => Promise.resolve(poolClient.connection),
      loadSnapshot: async () => {
        loads++;
        if (loads === 1) throw new Error('timeout exceeded when trying to connect');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return [composeContainer1];
      },
    });
    const first: StackBroadcastEvent[] = [];
    recovering.subscribe(collectStatus(first));
    await waitForCondition(() => backoffs.length === 1);
    recovering.subscribe(() => undefined);
    await waitForCondition(() => release !== undefined);
    recovering.subscribe(() => undefined);

    expect(resyncRequests).toEqual(['requested']);
    release?.();
    await waitForCondition(() => first.length === 1);
    expect(loads).toBe(2);
    listen.mockRestore();
    timers.mockRestore();
    errors.mockRestore();
    debug.mockRestore();
    await recovering.stop();
  });

  it('sends a subscriber that joins after the first load the stacks from memory, without another load', async () => {
    const first: StackBroadcastEvent[] = [];
    service.subscribe(collectStatus(first));
    await waitForCondition(() => first.length === 1);
    const second: StackBroadcastEvent[] = [];
    service.subscribe(collectStatus(second));

    expect(second).toEqual(first);
    expect(loadSnapshotFn).toHaveBeenCalledTimes(1);
  });
});

// The default connect and loadSnapshot are the production defaults used
// when no deps are injected. They use dynamic imports so we mock those modules
// here; bun resolves dynamic imports at call time, so the mocks apply even
// though StackStatusBroadcastService was already imported above.
mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({ ...real, 
  loadDatabaseConfig: () => ({}),
}));

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({ ...real, 
  databaseConnectionManager: {
    getClient: async () => ({
      getPool: () => ({}),
      listen: async () => fakeListenerConnection().connection,
    }),
  },
}));

mockModule<typeof import('@/lib/database/repositories/docker-container-event-repository')>('@/lib/database/repositories/docker-container-event-repository', (real) => ({ ...real, 
  DockerContainerEventRepository: class {
    async getCurrentSnapshot() { return []; }
  },
}));

describe('default dependency implementations', () => {
  it('uses the default connect and loadSnapshot when no deps are injected', async () => {
    const service = new StackStatusBroadcastService();
    const received: unknown[] = [];
    const unsub = service.subscribe((event) => { received.push(event); });
    await waitForCondition(() => received.some((e) => (e as { type: string }).type === 'status'));
    unsub();
    await service.stop();
    // sendInit fires a 'status' event with an empty entries list (snapshot is empty)
    expect(received.some((e) => (e as { type: string }).type === 'status')).toBe(true);
  });
});

describe('StackStatusBroadcastService re-subscribe while connecting', () => {
  it('ends with one listening connection when a re-subscribe lands while the first connection is still being made', async () => {
    const clients = [createMockPoolClient(), createMockPoolClient()];
    const handOut: (() => void)[] = [];
    const service = new StackStatusBroadcastService({
      connect: () => {
        const client = clients[handOut.length];
        return new Promise((resolve) => handOut.push(() => resolve(client.connection)));
      },
      loadSnapshot: () => Promise.resolve([]),
    });

    service.subscribe(() => undefined)();
    const received: StackBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    for (const hand of handOut) hand();
    await waitForCondition(() => received.length >= 1);

    expect(clients[0].released).toBe(true);
    expect(clients[0].notificationHandlers).toEqual([]);
    expect(received[0]).toEqual({ type: 'status', entries: [] });

    clients[1].emit('notification', { channel: 'deploy_change', payload: JSON.stringify({ stack: 'plex', host: 'server1' }) });
    expect(received.at(-1)).toEqual({ type: 'deploy_changed', stack: 'plex', host: 'server1' });
    await service.stop();
  });
});
