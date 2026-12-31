import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { connectPooledListener } from '@/lib/database/pg-listener';
import { ProxmoxStateBroadcastService, type ProxmoxStateSnapshot } from '../proxmox-state-broadcast-service';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { waitForCondition } from '@/lib/test/wait-for-condition';

type State = 'collecting' | 'unreachable' | 'token_rejected';

function snapshot(state: State): ProxmoxStateSnapshot {
  return {
    connections: [{
      connectionId: 'pve.lan',
      host: 'pve.lan',
      port: 8006,
      state,
      lastSuccessAt: 1_000,
      updatedAt: 2_000,
    }],
  };
}

const states = (received: ProxmoxStateSnapshot[]) => received.map((s) => s.connections[0]?.state);

let timeoutSpy: { mockRestore: () => void };
let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

beforeEach(() => {
  timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout);
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  timeoutSpy.mockRestore();
  errorSpy.mockRestore();
});

describe('ProxmoxStateBroadcastService', () => {
  it('sends the recorded state once listening, and again on each NOTIFY', async () => {
    const fake = fakeListenerConnection();
    const queue: State[] = ['unreachable', 'collecting'];
    const service = new ProxmoxStateBroadcastService({
      connect: () => Promise.resolve(fake.connection),
      loadSnapshot: () => Promise.resolve(snapshot(queue.shift() ?? 'collecting')),
    });

    const received: ProxmoxStateSnapshot[] = [];
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => received.length === 1);

    fake.notify('proxmox_state_change');
    await waitForCondition(() => received.length === 2);

    expect(states(received)).toEqual(['unreachable', 'collecting']);
    expect(fake.listened()).toEqual(['LISTEN proxmox_state_change', 'LISTEN proxmox_connections_change']);
    await service.stop();
  });

  it('reloads when a connection is saved or removed, so the page leaves "not set up" without the worker', async () => {
    const fake = fakeListenerConnection();
    let stored: ProxmoxStateSnapshot = { connections: [] };
    const service = new ProxmoxStateBroadcastService({
      connect: () => Promise.resolve(fake.connection),
      loadSnapshot: () => Promise.resolve(stored),
    });

    const received: ProxmoxStateSnapshot[] = [];
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => received.length === 1);
    stored = snapshot('collecting');
    fake.notify('proxmox_connections_change');
    await waitForCondition(() => received.length === 2);

    expect(received[1]).toEqual(snapshot('collecting'));
    await service.stop();
  });

  it('ignores notifications on other channels', async () => {
    const fake = fakeListenerConnection();
    let loads = 0;
    const service = new ProxmoxStateBroadcastService({
      connect: () => Promise.resolve(fake.connection),
      loadSnapshot: () => {
        loads++;
        return Promise.resolve(snapshot('collecting'));
      },
    });

    const received: ProxmoxStateSnapshot[] = [];
    service.subscribe((s) => received.push(s));
    await waitForCondition(() => received.length === 1);
    fake.notify('settings_change');
    fake.notify('proxmox_state_change');
    await waitForCondition(() => received.length === 2);

    expect(loads).toBe(2);
    await service.stop();
  });

  it('reloads and fans out after it listens again, so a state written while the listener was down still arrives', async () => {
    const first = fakeListenerConnection();
    const second = fakeListenerConnection();
    const connections = [first.connection, second.connection];
    let stored: State = 'collecting';
    const service = new ProxmoxStateBroadcastService({
      connect: () => Promise.resolve(connections.shift()!),
      loadSnapshot: () => Promise.resolve(snapshot(stored)),
    });

    const a: ProxmoxStateSnapshot[] = [];
    const b: ProxmoxStateSnapshot[] = [];
    service.subscribe((s) => a.push(s));
    await waitForCondition(() => a.length === 1);
    service.subscribe((s) => b.push(s));
    await waitForCondition(() => b.length === 1);

    stored = 'unreachable';
    first.fail();
    await waitForCondition(() => a.length === 2 && b.length === 2);

    expect(states(a)).toEqual(['collecting', 'unreachable']);
    expect(states(b)).toEqual(['collecting', 'unreachable']);
    expect(second.listened()).toEqual(['LISTEN proxmox_state_change', 'LISTEN proxmox_connections_change']);
    await service.stop();
  });
});

describe('proxmoxStateBroadcastService', () => {
  // The default wiring loads modules, which a timer spy that never yields to the event loop would starve.
  beforeEach(() => timeoutSpy.mockRestore());

  it('listens on a pooled connection and sends the state table without the reason', async () => {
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
    void mock.module('@/lib/database/repositories/proxmox-state-repository', () => ({
      PROXMOX_STATE_NOTIFY_CHANNEL: 'proxmox_state_change',
      ProxmoxStateRepository: class {
        constructor(p: unknown) {
          repoPools.push(p);
        }
        list = () => Promise.resolve([{ ...snapshot('unreachable').connections[0], reason: 'HTTP 500 detail' }]);
      },
    }));
    const { proxmoxStateBroadcastService } = await import('../proxmox-state-broadcast-service');
    const received: ProxmoxStateSnapshot[] = [];
    try {
      proxmoxStateBroadcastService.subscribe((s) => received.push(s));
      await waitForCondition(() => received.length > 0);

      expect(received).toEqual([snapshot('unreachable')]);
      expect(repoPools).toEqual([pool]);
      expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(['LISTEN proxmox_state_change', 'LISTEN proxmox_connections_change']);
    } finally {
      await proxmoxStateBroadcastService.stop();
    }
  });
});
