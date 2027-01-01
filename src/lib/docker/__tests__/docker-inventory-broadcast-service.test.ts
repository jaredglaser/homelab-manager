import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { connectPooledListener } from '@/lib/database/pg-listener';
import { EventEmitter } from 'node:events';
import { DockerInventoryBroadcastService, rowToInventory, notifyPayloadToInventory, type DockerInventoryBroadcastServiceDeps } from '../docker-inventory-broadcast-service';
import type { DockerInventorySnapshotContainer, DockerInventoryBroadcastEvent } from '@/types/docker-inventory';
import type { DockerContainerEventRow } from '@/lib/database/repositories/docker-container-event-repository';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const container1: DockerInventorySnapshotContainer = {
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
  ports: [{ containerPort: 32400, protocol: 'tcp', hostIp: null, hostPort: 32400 }],
  mounts: [{ type: 'volume', source: 'plex-config', destination: '/config', rw: true }],
  updatedAt: new Date('2026-04-16T10:00:00Z'),
};

const container2: DockerInventorySnapshotContainer = {
  host: 'server1',
  containerId: 'def456',
  name: 'traefik',
  image: 'traefik:latest',
  imageDigest: null,
  state: 'exited',
  composeProject: null,
  serviceKey: '',
  startedAt: null,
  finishedAt: new Date('2026-04-16T09:00:00Z'),
  exitCode: 1,
  labels: {},
  ports: [],
  mounts: [],
  updatedAt: new Date('2026-04-16T09:00:00Z'),
};

const CHANNEL = 'docker_container_change';

function upsertPayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    at: '2026-04-16T11:00:00Z',
    host: 'server1',
    container_id: 'abc123',
    event_type: 'upsert',
    state: 'running',
    name: 'plex',
    image: 'plexinc/pms-docker:latest',
    compose_project: 'media',
    service_key: 'media/plex',
    started_at: '2026-04-16T10:00:00Z',
    finished_at: null,
    exit_code: null,
    ...overrides,
  });
}

let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;
let debugSpy: ReturnType<typeof spyOn<Console, 'debug'>>;

beforeEach(() => {
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
  debugSpy = spyOn(console, 'debug').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
  infoSpy.mockRestore();
  debugSpy.mockRestore();
});

function setup(
  loadSnapshot: () => Promise<DockerInventorySnapshotContainer[]> = () => Promise.resolve([container1]),
  loadLabelsAndMounts?: DockerInventoryBroadcastServiceDeps['loadLabelsAndMounts'],
) {
  const connections: FakeListenerConnection[] = [];
  const service = new DockerInventoryBroadcastService({
    connect: () => {
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    },
    loadSnapshot,
    loadLabelsAndMounts,
  });
  const current = () => connections[connections.length - 1];
  return { service, connections, current };
}

function types(events: DockerInventoryBroadcastEvent[]): string[] {
  return events.map((e) => e.type);
}

describe('DockerInventoryBroadcastService', () => {
  it('listens before it loads the inventory it sends a new subscriber', async () => {
    let listenedAtLoad: string[] = [];
    const { service, current } = setup(() => {
      listenedAtLoad = current().listened();
      return Promise.resolve([container1, container2]);
    });
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    expect(listenedAtLoad).toEqual([`LISTEN ${CHANNEL}`]);
    expect(received).toEqual([{ type: 'init', containers: [container1, container2] }]);
    await service.stop();
  });

  it('sends a later subscriber its own inventory on the same connection', async () => {
    const { service, connections } = setup();
    const first: DockerInventoryBroadcastEvent[] = [];
    const second: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => first.push(e));
    await waitForCondition(() => first.length === 1);
    service.subscribe((e) => second.push(e));
    await waitForCondition(() => second.length === 1);

    expect(types(first)).toEqual(['init']);
    expect(types(second)).toEqual(['init']);
    expect(connections).toHaveLength(1);
    await service.stop();
  });

  it('does not send the inventory to a subscriber that left before it loaded', async () => {
    let resolveSnapshot!: (v: DockerInventorySnapshotContainer[]) => void;
    const slow = new Promise<DockerInventorySnapshotContainer[]>((r) => { resolveSnapshot = r; });
    let loads = 0;
    const { service } = setup(() => {
      loads++;
      return slow;
    });
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe(() => undefined);
    const unsubscribe = service.subscribe((e) => received.push(e));
    await waitForCondition(() => loads === 1);
    unsubscribe();
    resolveSnapshot([container1]);
    await slow;

    expect(received).toEqual([]);
    await service.stop();
  });

  it('forwards an upsert from a NOTIFY without labels', async () => {
    const { service, current } = setup();
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    current().notify(CHANNEL, upsertPayload());

    expect(types(received)).toEqual(['init', 'upsert']);
    const upsert = received[1];
    if (upsert.type !== 'upsert') throw new Error('expected an upsert');
    expect(upsert.container.containerId).toBe('abc123');
    expect(upsert.container.state).toBe('running');
    expect('labels' in upsert.container).toBe(false);
    await service.stop();
  });

  it('forwards a destroy from a NOTIFY', async () => {
    const { service, current } = setup();
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    current().notify(CHANNEL, JSON.stringify({ at: '2026-04-16T11:30:00Z', host: 'server1', container_id: 'abc123', event_type: 'destroy' }));

    expect(received[1]).toEqual({ type: 'destroy', host: 'server1', containerId: 'abc123', at: new Date('2026-04-16T11:30:00Z') });
    await service.stop();
  });

  it('drops a NOTIFY that is not JSON, misses a required field or fails the schema, and keeps going', async () => {
    const { service, current } = setup();
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    current().notify(CHANNEL, 'not-valid-json{{{');
    current().notify(CHANNEL, JSON.stringify({ at: '2026-04-16T11:00:00Z', container_id: 'abc123', event_type: 'upsert' }));
    current().notify(CHANNEL, upsertPayload({ state: 'bogus-state' }));
    current().notify(CHANNEL, upsertPayload({ event_type: 'rename' }));
    current().notify(CHANNEL, upsertPayload());

    expect(types(received)).toEqual(['init', 'upsert']);
    expect(errorSpy).toHaveBeenCalledTimes(3);
    await service.stop();
  });

  it('sends every subscriber each change, even when another subscriber throws', async () => {
    const { service, current } = setup();
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe(() => {
      throw new Error('subscriber bug');
    });
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    current().notify(CHANNEL, upsertPayload());

    expect(types(received)).toEqual(['init', 'upsert']);
    await service.stop();
  });

  it('closes the connection once the last subscriber leaves', async () => {
    const { service, current } = setup();
    const unsubscribeFirst = service.subscribe(() => undefined);
    const unsubscribeSecond = service.subscribe(() => undefined);
    await waitForCondition(() => current()?.listened().length === 1);

    unsubscribeFirst();
    expect(current().close).not.toHaveBeenCalled();
    unsubscribeSecond();
    expect(current().close).toHaveBeenCalledTimes(1);
  });

  it('sends every open subscriber the current inventory after it listens again, so a change made meanwhile shows', async () => {
    const stopped: DockerInventorySnapshotContainer = { ...container1, state: 'exited', updatedAt: new Date('2026-04-16T12:00:00Z') };
    let inventory = [container1];
    const { service, connections } = setup(() => Promise.resolve(inventory));
    const first: DockerInventoryBroadcastEvent[] = [];
    const second: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => first.push(e));
    service.subscribe((e) => second.push(e));
    await waitForCondition(() => first.length === 1 && second.length === 1);

    connections[0].fail(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
    inventory = [stopped];
    await waitForCondition(() => first.length === 2 && second.length === 2);

    expect(connections[1].listened()).toEqual([`LISTEN ${CHANNEL}`]);
    expect(first[1]).toEqual({ type: 'init', containers: [stopped] });
    expect(second[1]).toEqual({ type: 'init', containers: [stopped] });
    await service.stop();
  });

  it('sends a change that arrives during the reload after the reloaded inventory, so the reload cannot overwrite it', async () => {
    const loads: ((v: DockerInventorySnapshotContainer[]) => void)[] = [];
    const { service, connections } = setup(() => new Promise((resolve) => loads.push(resolve)));
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => loads.length === 1);
    loads[0]([container1]);
    await waitForCondition(() => received.length === 1);

    connections[0].fail();
    await waitForCondition(() => loads.length === 2);
    connections[1].notify(CHANNEL, upsertPayload({ state: 'exited' }));
    expect(types(received)).toEqual(['init']);
    loads[1]([container1]);
    await waitForCondition(() => received.length === 3);

    expect(types(received)).toEqual(['init', 'init', 'upsert']);
    const upsert = received[2];
    if (upsert.type !== 'upsert') throw new Error('expected an upsert');
    expect(upsert.container.state).toBe('exited');
    await service.stop();
  });

  it('still sends the held changes when the reload fails', async () => {
    let failLoad = false;
    const { service, connections } = setup(() => (failLoad ? Promise.reject(new Error('db down')) : Promise.resolve([container1])));
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    failLoad = true;
    connections[0].fail();
    await waitForCondition(() => connections.length === 2 && connections[1].listened().length === 1);
    connections[1].notify(CHANNEL, upsertPayload());
    await waitForCondition(() => received.length === 2);

    expect(types(received)).toEqual(['init', 'upsert']);
    await service.stop();
  });

  it('retries a failed reload while it stays listening, so open pages get the inventory without another reconnect', async () => {
    let failing = 0;
    const stopped: DockerInventorySnapshotContainer = { ...container1, state: 'exited' };
    let inventory = [container1];
    const { service, connections } = setup(() =>
      failing-- > 0 ? Promise.reject(new Error('timeout exceeded when trying to connect')) : Promise.resolve(inventory),
    );
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);

    failing = 2;
    inventory = [stopped];
    connections[0].fail();
    await waitForCondition(() => received.length === 2);

    expect(received[1]).toEqual({ type: 'init', containers: [stopped] });
    expect(connections).toHaveLength(2);
    expect(errorSpy.mock.calls.filter(([line]) => String(line).includes('Resync after LISTEN failed'))).toHaveLength(1);
    await service.stop();
  });

  it('loads again for a subscriber whose own first load failed, logging the failure only at debug', async () => {
    let failing = 0;
    const { service, connections } = setup(() =>
      failing-- > 0 ? Promise.reject(new Error('timeout exceeded when trying to connect')) : Promise.resolve([container1]),
    );
    const first: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => first.push(e));
    await waitForCondition(() => first.length === 1);

    failing = 1;
    const second: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => second.push(e));
    await waitForCondition(() => second.length === 1);

    expect(second).toEqual([{ type: 'init', containers: [container1] }]);
    expect(connections).toHaveLength(1);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(debugSpy).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('ends with one listening connection when a re-subscribe lands while the first connection is still being made', async () => {
    const fakes = [fakeListenerConnection(), fakeListenerConnection()];
    const handOut: (() => void)[] = [];
    const service = new DockerInventoryBroadcastService({
      connect: () => {
        const fake = fakes[handOut.length];
        return new Promise((resolve) => handOut.push(() => resolve(fake.connection)));
      },
      loadSnapshot: () => Promise.resolve([container1]),
    });

    service.subscribe(() => undefined)();
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    for (const hand of handOut) hand();
    await waitForCondition(() => received.length === 1);

    expect(fakes[0].close).toHaveBeenCalledTimes(1);
    expect(fakes[0].listened()).toEqual([]);
    expect(fakes[1].listened()).toEqual([`LISTEN ${CHANNEL}`]);
    fakes[1].notify(CHANNEL, JSON.stringify({ at: '2026-04-16T11:00:00Z', host: 'server1', container_id: 'def456', event_type: 'destroy' }));
    expect(types(received)).toEqual(['init', 'destroy']);
    await service.stop();
  });
});

describe('DockerInventoryBroadcastService labels and mounts of a container it has not sent in full', () => {
  const details = { labels: { 'hlm.role': 'agent' }, mounts: container1.mounts };
  const newUpsert = (overrides: Record<string, unknown> = {}) => upsertPayload({ container_id: 'new1', ...overrides });
  const newDestroy = JSON.stringify({ at: '2026-04-16T11:30:00Z', host: 'server1', container_id: 'new1', event_type: 'destroy' });

  async function open(loadLabelsAndMounts: NonNullable<DockerInventoryBroadcastServiceDeps['loadLabelsAndMounts']>) {
    const load = mock(loadLabelsAndMounts);
    const loadSnapshot = mock(() => Promise.resolve([container1]));
    const { service, current } = setup(loadSnapshot, load);
    const received: DockerInventoryBroadcastEvent[] = [];
    service.subscribe((e) => received.push(e));
    await waitForCondition(() => received.length === 1);
    return { service, received, load, loadSnapshot, notify: (payload: string) => current().notify(CHANNEL, payload) };
  }

  it('sends the change at once, then the same state with the labels and mounts, and reads them only once', async () => {
    const { service, received, load, loadSnapshot, notify } = await open(() => Promise.resolve(details));
    notify(newUpsert());
    expect(types(received)).toEqual(['init', 'upsert']);
    await waitForCondition(() => received.length === 3);
    expect(load.mock.calls).toEqual([['server1', 'new1', new Date('2026-04-16T11:00:00Z')]]);
    expect(received[2]).toMatchObject({ type: 'upsert', container: { containerId: 'new1', state: 'running', ...details } });

    notify(newUpsert({ state: 'exited' }));
    notify(upsertPayload());
    expect(types(received)).toEqual(['init', 'upsert', 'upsert', 'upsert', 'upsert']);
    expect(load).toHaveBeenCalledTimes(1);
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('keeps a change that arrives during the read', async () => {
    const read = Promise.withResolvers<typeof details>();
    const { service, received, load, notify } = await open(() => read.promise);
    notify(newUpsert({ state: 'created' }));
    notify(newUpsert({ state: 'running' }));
    read.resolve(details);
    await waitForCondition(() => received.length === 4);
    expect(received[3]).toMatchObject({ container: { state: 'running', ...details } });
    expect(load).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('does not bring back a container removed during the read', async () => {
    const read = Promise.withResolvers<typeof details>();
    const { service, received, notify } = await open(() => read.promise);
    notify(newUpsert());
    notify(newDestroy);
    read.resolve(details);
    await read.promise;
    await Promise.resolve();
    expect(types(received)).toEqual(['init', 'upsert', 'destroy']);
    await service.stop();
  });

  it('loads the full inventory when the read fails', async () => {
    const { service, received, notify } = await open(() => Promise.reject(new Error('db down')));
    notify(newUpsert());
    await waitForCondition(() => received.length === 3);
    expect(types(received)).toEqual(['init', 'upsert', 'init']);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    await service.stop();
  });
});

describe('DockerInventoryBroadcastService with its default database wiring', () => {
  it('listens on a pooled connection and sends the running containers from the event log, without destroyed ones', async () => {
    const poolClient = Object.assign(new EventEmitter(), {
      query: mock((_sql: string) => Promise.resolve({ rows: [] })),
      release: mock(() => undefined),
    });
    const pool = { connect: mock(() => Promise.resolve(poolClient)) };
    const upsert: DockerContainerEventRow = {
      at: new Date('2026-04-16T10:00:00Z'),
      host: 'server1',
      containerId: 'abc123',
      eventType: 'upsert',
      state: 'running',
      name: 'plex',
      image: 'plexinc/pms-docker:latest',
      imageDigest: null,
      labels: {},
      ports: [],
      mounts: [],
      composeProject: null,
      serviceKey: null,
      startedAt: null,
      finishedAt: null,
      exitCode: null,
    };
    const destroyed: DockerContainerEventRow = {
      at: new Date('2026-04-16T10:01:00Z'),
      host: 'server1',
      containerId: 'def456',
      eventType: 'destroy',
    };
    void mock.module('@/lib/clients/database-client', () => ({
      databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => pool, listen: () => connectPooledListener(pool as never) }) },
    }));
    void mock.module('@/lib/database/repositories/docker-container-event-repository', () => ({
      DockerContainerEventRepository: class {
        getCurrentSnapshot = () => Promise.resolve([upsert, destroyed]);
      },
    }));
    timeoutSpy.mockRestore();
    const service = new DockerInventoryBroadcastService();
    const received: DockerInventoryBroadcastEvent[] = [];
    try {
      service.subscribe((e) => received.push(e));
      await waitForCondition(() => received.length > 0);

      expect(poolClient.query).toHaveBeenCalledWith(`LISTEN ${CHANNEL}`);
      expect(received).toEqual([{ type: 'init', containers: [rowToInventory(upsert)] }]);
    } finally {
      await service.stop();
    }
    expect(poolClient.release).toHaveBeenCalledWith(true);
  });
});

describe('rowToInventory', () => {
  const baseRow: DockerContainerEventRow = {
    at: new Date('2026-04-16T10:00:00Z'),
    host: 'server1',
    containerId: 'abc123',
    eventType: 'upsert',
    state: 'running',
    name: 'plex',
    image: 'plexinc/pms-docker:latest',
    imageDigest: null,
    labels: { 'com.docker.compose.project': 'media' },
    ports: [{ containerPort: 32400, protocol: 'tcp', hostIp: null, hostPort: 32400 }],
    mounts: [{ type: 'volume', source: 'plex-config', destination: '/config', rw: true }],
    composeProject: 'media',
    serviceKey: 'media/plex',
    startedAt: new Date('2026-04-16T09:50:00Z'),
    finishedAt: null,
    exitCode: null,
  };

  function asUpsert(row: DockerContainerEventRow) {
    if (row.eventType !== 'upsert') throw new Error('expected upsert row');
    return row;
  }

  it('maps all fields from a full row', () => {
    const result = rowToInventory(asUpsert(baseRow));
    expect(result.host).toBe('server1');
    expect(result.containerId).toBe('abc123');
    expect(result.name).toBe('plex');
    expect(result.image).toBe('plexinc/pms-docker:latest');
    expect(result.state).toBe('running');
    expect(result.composeProject).toBe('media');
    expect(result.serviceKey).toBe('media/plex');
    expect(result.startedAt).toEqual(new Date('2026-04-16T09:50:00Z'));
    expect(result.finishedAt).toBeNull();
    expect(result.exitCode).toBeNull();
    expect(result.labels).toEqual({ 'com.docker.compose.project': 'media' });
    expect(result.ports).toEqual(baseRow.ports);
    expect(result.mounts).toEqual(baseRow.mounts);
    expect(result.updatedAt).toEqual(new Date('2026-04-16T10:00:00Z'));
  });

  it('defaults null serviceKey to empty string', () => {
    const result = rowToInventory(asUpsert({ ...baseRow, serviceKey: null }));
    expect(result.serviceKey).toBe('');
  });

  it('defaults null labels to empty object', () => {
    const result = rowToInventory(
      asUpsert({ ...baseRow, labels: null as unknown as Record<string, string> }),
    );
    expect(result.labels).toEqual({});
  });

  it('defaults null ports and mounts to empty arrays', () => {
    const result = rowToInventory(
      asUpsert({ ...baseRow, ports: null as unknown as typeof baseRow.ports, mounts: null as unknown as typeof baseRow.mounts }),
    );
    expect(result.ports).toEqual([]);
    expect(result.mounts).toEqual([]);
  });
});

describe('notifyPayloadToInventory', () => {
  const basePayload = {
    at: '2026-04-16T11:00:00Z',
    host: 'server1',
    container_id: 'abc123',
    event_type: 'upsert',
    state: 'running',
    name: 'plex',
    image: 'plexinc/pms-docker:latest',
    compose_project: 'media',
    service_key: 'media/plex',
    started_at: '2026-04-16T10:00:00Z',
    finished_at: null,
    exit_code: null,
    ports: [{ containerPort: 80, protocol: 'tcp', hostIp: null, hostPort: 8080 }],
  };

  function payloadWithout(field: keyof typeof basePayload): Record<string, unknown> {
    const payload: Record<string, unknown> = { ...basePayload };
    delete payload[field];
    return payload;
  }

  it('maps all fields from a NOTIFY payload', () => {
    const result = notifyPayloadToInventory(basePayload);
    expect(result.host).toBe('server1');
    expect(result.containerId).toBe('abc123');
    expect(result.name).toBe('plex');
    expect(result.state).toBe('running');
    expect(result.composeProject).toBe('media');
    expect(result.serviceKey).toBe('media/plex');
    expect(result.startedAt).toEqual(new Date('2026-04-16T10:00:00Z'));
    expect(result.finishedAt).toBeNull();
    expect(result.exitCode).toBeNull();
    expect(result.updatedAt).toEqual(new Date('2026-04-16T11:00:00Z'));
  });

  it('maps a single-entry ports array to that entry', () => {
    const result = notifyPayloadToInventory(basePayload);
    expect(result.ports).toEqual(basePayload.ports);
  });

  it('leaves ports undefined (not []) when the field is absent from the payload', () => {
    const result = notifyPayloadToInventory(payloadWithout('ports'));
    expect(result.ports).toBeUndefined();
  });

  it('leaves ports undefined (not []) when the payload carries ports: null (oversized-payload guard)', () => {
    const result = notifyPayloadToInventory({ ...basePayload, ports: null });
    expect(result.ports).toBeUndefined();
  });

  it('defaults null nullable fields to empty values', () => {
    const result = notifyPayloadToInventory({
      ...basePayload,
      name: null,
      image: null,
      state: null,
      compose_project: null,
      service_key: null,
      started_at: null,
      finished_at: null,
    });
    expect(result.name).toBe('');
    expect(result.image).toBe('');
    expect(result.state).toBe('unknown');
    expect(result.composeProject).toBeNull();
    expect(result.serviceKey).toBe('');
    expect(result.startedAt).toBeNull();
    expect(result.finishedAt).toBeNull();
  });

  it('leaves out labels and mounts, which a NOTIFY payload never carries', () => {
    const result = notifyPayloadToInventory(basePayload);
    expect('labels' in result).toBe(false);
    expect('mounts' in result).toBe(false);
  });

  it('maps finished_at when present', () => {
    const result = notifyPayloadToInventory({
      ...basePayload,
      finished_at: '2026-04-16T11:30:00Z',
      exit_code: 1,
    });
    expect(result.finishedAt).toEqual(new Date('2026-04-16T11:30:00Z'));
    expect(result.exitCode).toBe(1);
  });

  it('throws when host is missing', () => {
    expect(() => notifyPayloadToInventory(payloadWithout('host'))).toThrow(/missing required field 'host'/);
  });

  it('throws when container_id is missing', () => {
    expect(() => notifyPayloadToInventory(payloadWithout('container_id'))).toThrow(/missing required field 'container_id'/);
  });

  it('throws when event_type is missing', () => {
    expect(() => notifyPayloadToInventory(payloadWithout('event_type'))).toThrow(/missing required field 'event_type'/);
  });

  it('throws when at is missing', () => {
    expect(() => notifyPayloadToInventory(payloadWithout('at'))).toThrow(/missing required field 'at'/);
  });
});

describe('zDockerInventoryBroadcastEvent', () => {
  it('parses a valid upsert frame', async () => {
    const { zDockerInventoryBroadcastEvent } = await import('@/types/docker-inventory');
    const frame = {
      type: 'upsert',
      container: {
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
        updatedAt: new Date('2026-04-16T11:00:00Z'),
      },
    };
    const result = zDockerInventoryBroadcastEvent.safeParse(frame);
    expect(result.success).toBe(true);
    // Upsert shape omits labels; zod strips them if present.
    if (result.success && result.data.type === 'upsert') {
      expect('labels' in result.data.container).toBe(false);
    }
  });

  it('rejects a snapshot container missing the required labels field', async () => {
    const { zDockerInventoryBroadcastEvent } = await import('@/types/docker-inventory');
    const frame = {
      type: 'init',
      containers: [
        {
          host: 'server1',
          containerId: 'abc123',
          name: 'plex',
          image: 'plexinc/pms-docker:latest',
          state: 'running',
          composeProject: null,
          serviceKey: '',
          startedAt: null,
          finishedAt: null,
          exitCode: null,
          updatedAt: new Date(),
          // labels intentionally missing; snapshot requires it
        },
      ],
    };
    const result = zDockerInventoryBroadcastEvent.safeParse(frame);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((i) => i.path.includes('labels'))).toBe(true);
    }
  });
});
