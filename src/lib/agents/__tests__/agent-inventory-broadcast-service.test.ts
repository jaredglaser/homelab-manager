import { describe, it, expect, mock, spyOn } from 'bun:test';
import { connectPooledListener } from '@/lib/database/pg-listener';
import { AgentInventoryBroadcastService } from '../agent-inventory-broadcast-service';
import type { AgentInventorySnapshot } from '@/lib/hosts/agent-inventory';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

function snapshot(id: number): AgentInventorySnapshot {
  return {
    entries: [
      {
        id,
        name: `host-${id}`,
        agentUrl: `http://host-${id}:9090`,
        capabilities: {},
        pending: false,
        status: 'online',
        version: '0.1.0',
        agentImage: null,
        agentImageTag: null,
        agentImageDigest: null,
        agentOutOfDate: false,
        failure: null,
        update: null,
        enrollment: null,
        checkedAt: new Date().toISOString(),
      },
    ],
    sweptAt: new Date().toISOString(),
  };
}

const ids = (received: AgentInventorySnapshot[]) => received.map((s) => s.entries[0].id);

describe('AgentInventoryBroadcastService', () => {
  it('sends the current snapshot to each subscriber when it subscribes', async () => {
    const fake = fakeListenerConnection();
    const service = new AgentInventoryBroadcastService({
      connect: () => Promise.resolve(fake.connection),
      loadSnapshot: () => Promise.resolve(snapshot(1)),
    });

    const first: AgentInventorySnapshot[] = [];
    const second: AgentInventorySnapshot[] = [];
    service.subscribe((s) => first.push(s));
    service.subscribe((s) => second.push(s));
    await waitForCondition(() => first.length >= 1 && second.length >= 1);

    expect(ids(first)[0]).toBe(1);
    expect(ids(second)[0]).toBe(1);
    await service.stop();
  });

  it.each(['agent_inventory_change', 'managed_hosts_change'])(
    'fans a NOTIFY on %s out to every subscriber as a reloaded snapshot',
    async (channel) => {
      const fake = fakeListenerConnection();
      let version = 1;
      const service = new AgentInventoryBroadcastService({
        connect: () => Promise.resolve(fake.connection),
        loadSnapshot: () => Promise.resolve(snapshot(version++)),
      });

      const a: AgentInventorySnapshot[] = [];
      const b: AgentInventorySnapshot[] = [];
      service.subscribe((s) => a.push(s));
      await waitForCondition(() => a.length === 1);
      service.subscribe((s) => b.push(s));
      await waitForCondition(() => b.length === 1);

      fake.notify(channel);
      await waitForCondition(() => a.length === 2 && b.length === 2);

      expect(ids(a)).toEqual([1, 3]);
      expect(ids(b)).toEqual([2, 3]);
      expect(fake.listened()).toEqual(['LISTEN agent_inventory_change', 'LISTEN managed_hosts_change']);
      await service.stop();
    },
  );

  it('sends nothing to a subscriber after it unsubscribes', async () => {
    const fake = fakeListenerConnection();
    const service = new AgentInventoryBroadcastService({
      connect: () => Promise.resolve(fake.connection),
      loadSnapshot: () => Promise.resolve(snapshot(1)),
    });

    const gone: AgentInventorySnapshot[] = [];
    const still: AgentInventorySnapshot[] = [];
    service.subscribe((s) => still.push(s));
    await waitForCondition(() => still.length === 1);
    const unsub = service.subscribe((s) => gone.push(s));
    await waitForCondition(() => gone.length === 1);
    unsub();
    const before = still.length;
    fake.notify('managed_hosts_change');
    await waitForCondition(() => still.length > before);

    expect(gone).toHaveLength(1);
    await service.stop();
  });

  it('reloads after it listens again, so a host change committed while disconnected still arrives', async () => {
    const first = fakeListenerConnection();
    const second = fakeListenerConnection();
    const connections = [first.connection, second.connection];
    let stored = 1;
    const service = new AgentInventoryBroadcastService({
      connect: () => Promise.resolve(connections.shift()!),
      loadSnapshot: () => Promise.resolve(snapshot(stored)),
    });

    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    const timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      queueMicrotask(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout);
    try {
      const received: AgentInventorySnapshot[] = [];
      service.subscribe((s) => received.push(s));
      await waitForCondition(() => received.length === 1);

      first.fail();
      stored = 2;
      await waitForCondition(() => received.length === 2);

      expect(ids(received)).toEqual([1, 2]);
      expect(second.listened()).toEqual(['LISTEN agent_inventory_change', 'LISTEN managed_hosts_change']);
      expect(String(errorSpy.mock.calls[0]?.[0])).toContain('[AgentInventoryBroadcastService] Listener connection lost');
    } finally {
      timeoutSpy.mockRestore();
      errorSpy.mockRestore();
      await service.stop();
    }
  });
});

describe('agentInventoryBroadcastService', () => {
  it('listens for sweeps and host changes on a pooled connection and builds the snapshot from the stored hosts', async () => {
    const client = {
      on: mock(() => undefined),
      query: mock<(sql: string) => Promise<unknown>>(() => Promise.resolve({ rows: [] })),
      release: mock(() => undefined),
      removeAllListeners: mock(() => undefined),
    };
    const pool = { connect: mock(() => Promise.resolve(client)) };
    const repoPools: unknown[] = [];
    void mock.module('@/lib/clients/database-client', () => ({
      databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => pool, listen: () => connectPooledListener(pool as never) }) },
    }));
    void mock.module('@/lib/database/repositories/host-repository', () => ({
      HOSTS_NOTIFY_CHANNEL: 'managed_hosts_change',
      HostRepository: class {
        constructor(p: unknown) {
          repoPools.push(p);
        }
        findAll = () => Promise.resolve([]);
      },
    }));
    const { agentInventoryBroadcastService } = await import('../agent-inventory-broadcast-service');
    const received: AgentInventorySnapshot[] = [];
    try {
      agentInventoryBroadcastService.subscribe((s) => received.push(s));
      await waitForCondition(() => received.length > 0);

      expect(received).toEqual([{ entries: [], sweptAt: null }]);
      expect(repoPools).toEqual([pool]);
      expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
        'LISTEN agent_inventory_change',
        'LISTEN managed_hosts_change',
      ]);
    } finally {
      await agentInventoryBroadcastService.stop();
    }
  });
});
