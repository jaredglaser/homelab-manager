import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { DockerInventoryBroadcastService } from '@/lib/docker/docker-inventory-broadcast-service';
import { PostUpdateWatcher } from '@/lib/image-updates/post-update-watcher';
import { fakeListenerConnection, type FakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const NOW = Date.parse('2026-04-16T12:00:00Z');

let timeoutSpy: { mockRestore: () => void };
let clearSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;

beforeEach(() => {
  // The watcher's 5 s poll is held so only the debounce after a container change can run the check.
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === undefined || ms < 5_000) queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  clearSpy = spyOn(globalThis, 'clearTimeout').mockImplementation(() => undefined);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
  infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  clearSpy.mockRestore();
  errorSpy.mockRestore();
  infoSpy.mockRestore();
});

function upsert(state: string): string {
  return JSON.stringify({
    at: new Date(NOW).toISOString(),
    host: 'server1',
    container_id: 'abc123',
    event_type: 'upsert',
    state,
    name: 'plex',
    image: 'plexinc/pms-docker:1.41',
    compose_project: 'media',
    service_key: 'media/plex',
    started_at: null,
    finished_at: null,
    exit_code: null,
  });
}

function setup() {
  const connections: FakeListenerConnection[] = [];
  const inventory = new DockerInventoryBroadcastService({
    connect: () => {
      const fake = fakeListenerConnection();
      connections.push(fake);
      return Promise.resolve(fake.connection);
    },
    loadSnapshot: () => Promise.resolve([]),
  });
  const checks: string[] = [];
  const watcher = new PostUpdateWatcher({
    loadSnapshot: () => Promise.resolve([{ at: new Date(NOW) }]),
    runCheck: (stack, host) => {
      checks.push(`${host}/${stack}`);
      return Promise.resolve();
    },
    subscribe: (callback) => inventory.subscribe(callback),
    now: () => NOW,
  });
  return { inventory, watcher, connections, checks };
}

describe('PostUpdateWatcher on the Docker inventory broadcast', () => {
  it('runs the check once a container of the updated stack changes', async () => {
    const { inventory, watcher, connections, checks } = setup();
    watcher.arm('media', 'server1', NOW);
    await waitForCondition(() => connections[0]?.listened().length === 1);

    connections[0].notify('docker_container_change', upsert('running'));
    await waitForCondition(() => checks.length === 1);

    expect(checks).toEqual(['server1/media']);
    expect(connections[0].close).toHaveBeenCalledTimes(1);

    watcher.arm('media', 'server1', NOW);
    await waitForCondition(() => connections[1]?.listened().length === 1);
    watcher.stop();
    expect(connections[1].close).toHaveBeenCalledTimes(1);
    await inventory.stop();
  });

  it('still reacts to container changes after the database connection comes back', async () => {
    const { inventory, watcher, connections, checks } = setup();
    watcher.arm('media', 'server1', NOW);
    await waitForCondition(() => connections[0]?.listened().length === 1);

    connections[0].fail();
    await waitForCondition(() => connections[1]?.listened().length === 1);
    connections[1].notify('docker_container_change', upsert('running'));
    await waitForCondition(() => checks.length === 1);

    expect(checks).toEqual(['server1/media']);
    watcher.stop();
    await inventory.stop();
  });
});
