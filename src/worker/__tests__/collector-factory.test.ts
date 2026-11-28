import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { Pool } from 'pg';
import type { ProxmoxCollectorStateWrite } from '@/lib/database/repositories/proxmox-state-repository';
import { BaseCollector } from '@/worker/collectors/base-collector';
import { proxmoxConnectionManager, ProxmoxRequestError, type ProxmoxClient } from '@/lib/clients/proxmox-client';

// Suppress console output during tests
const originalConsoleLog = console.log;
const originalConsoleInfo = console.info;
const originalConsoleError = console.error;

function createMockDb() {
  return {
    id: 'test',
    getPool: () => ({}) as unknown as Pool,
    connect: mock(async () => {}),
    isConnected: () => true,
    close: mock(async () => {}),
  };
}

/** Extract first argument from each console.info mock call */
function getMockInfoCalls(): unknown[] {
  const mockFn = console.info as unknown as { mock: { calls: unknown[][] } };
  return mockFn.mock.calls.map((c) => c[0]);
}

function createWorkerConfig(overrides?: Partial<WorkerConfig>): WorkerConfig {
  return {
    docker: { enabled: false },
    zfs: { enabled: false },
    proxmox: { enabled: false },
    collection: { interval: 1000 },
    agents: { allowInsecurePlaintext: true },
    ...overrides,
  };
}

// Store original env to restore
const originalEnv = { ...process.env };

function clearZFSEnv() {
  Object.keys(process.env).forEach((key) => {
    if (key.startsWith('ZFS_HOST')) delete process.env[key];
  });
}

function clearProxmoxEnv() {
  Object.keys(process.env).forEach((key) => {
    if (key.startsWith('PROXMOX_')) delete process.env[key];
  });
}

function restoreEnv() {
  clearZFSEnv();
  clearProxmoxEnv();
  Object.assign(process.env, originalEnv);
}

describe('resolveAgentUrl', () => {
  let savedEnv: string | undefined;

  beforeEach(() => {
    savedEnv = process.env.WORKER_LOCALHOST_AGENT;
    delete process.env.WORKER_LOCALHOST_AGENT;
  });

  afterEach(() => {
    if (savedEnv === undefined) {
      delete process.env.WORKER_LOCALHOST_AGENT;
    } else {
      process.env.WORKER_LOCALHOST_AGENT = savedEnv;
    }
  });

  it('returns url unchanged when WORKER_LOCALHOST_AGENT is not set', async () => {
    const { resolveAgentUrl } = await import('../collector-factory');
    expect(resolveAgentUrl('http://192.168.1.50:9090')).toBe('http://192.168.1.50:9090');
    expect(resolveAgentUrl('http://localhost:9090')).toBe('http://localhost:9090');
  });

  it('replaces localhost with docker host', async () => {
    process.env.WORKER_LOCALHOST_AGENT = 'hlm-agent';
    const { resolveAgentUrl } = await import('../collector-factory');
    expect(resolveAgentUrl('http://localhost:9090')).toBe('http://hlm-agent:9090');
    expect(resolveAgentUrl('http://127.0.0.1:9090')).toBe('http://hlm-agent:9090');
    expect(resolveAgentUrl('http://192.168.1.50:9090')).toBe('http://192.168.1.50:9090');
  });
});

describe('createCollectors', () => {
  let db: ReturnType<typeof createMockDb>;
  const stateStore = { record: mock(async () => {}) };

  let runSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    db = createMockDb();
    console.log = mock(() => {});
    console.info = mock(() => {});
    console.error = mock(() => {});
    // Prevent collectors from actually running (and making real network calls)
    runSpy = spyOn(BaseCollector.prototype, 'run').mockResolvedValue(undefined);
    clearZFSEnv();
    clearProxmoxEnv();
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.info = originalConsoleInfo;
    console.error = originalConsoleError;
    runSpy.mockRestore();
    restoreEnv();
  });

  it('should return empty collectors when all env-configured collectors are disabled', async () => {
    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();

    const config = createWorkerConfig({ docker: { enabled: false }, zfs: { enabled: false }, proxmox: { enabled: false } });
    const { collectors, runners } = createCollectors(db as unknown as DatabaseClient, config, controller, stack, stateStore);

    expect(collectors).toHaveLength(0);
    expect(runners).toHaveLength(0);

    controller.abort();
  });

  it('should not create any env-configured collectors for docker or zfs (managed-host-only)', async () => {
    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();

    const config = createWorkerConfig({ docker: { enabled: true }, zfs: { enabled: true } });
    const { collectors, runners } = createCollectors(db as unknown as DatabaseClient, config, controller, stack, stateStore);

    // Docker and ZFS collectors are only created via createCollectorsForManagedHosts
    expect(collectors).toHaveLength(0);
    expect(runners).toHaveLength(0);

    controller.abort();
  });

  it('should log disabled message when proxmox is disabled', async () => {
    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();

    const config = createWorkerConfig({ proxmox: { enabled: false } });
    createCollectors(db as unknown as DatabaseClient, config, controller, stack, stateStore);

    const logCalls = getMockInfoCalls();
    expect(logCalls).toContain('[Worker] Proxmox collector disabled');

    controller.abort();
  });

  it('should log "not configured" when proxmox enabled but no env vars', async () => {
    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();

    const config = createWorkerConfig({ proxmox: { enabled: true } });
    const { collectors, runners } = createCollectors(db as unknown as DatabaseClient, config, controller, stack, stateStore);

    const logCalls = getMockInfoCalls();
    expect(logCalls).toContain('[Worker] Proxmox enabled but not configured');
    expect(collectors).toHaveLength(0);
    expect(runners).toHaveLength(0);

    controller.abort();
  });

  it('should create Proxmox collector when proxmox enabled and configured', async () => {
    process.env.PROXMOX_HOST = '192.168.1.200';
    process.env.PROXMOX_TOKEN_ID = 'root@pam!test';
    process.env.PROXMOX_TOKEN_SECRET = '12345678-1234-1234-1234-123456789012';

    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();

    const config = createWorkerConfig({ proxmox: { enabled: true } });
    const { collectors, runners } = createCollectors(db as unknown as DatabaseClient, config, controller, stack, stateStore);

    expect(collectors).toHaveLength(1);
    expect(runners).toHaveLength(1);
    expect(collectors[0].name).toBe('ProxmoxCollector[192.168.1.200]');

    controller.abort();
  });

  it('gives the Proxmox collector the state store it was passed', async () => {
    process.env.PROXMOX_HOST = '192.168.1.200';
    process.env.PROXMOX_TOKEN_ID = 'root@pam!test';
    process.env.PROXMOX_TOKEN_SECRET = '12345678-1234-1234-1234-123456789012';
    runSpy.mockRestore();
    const getClient = spyOn(proxmoxConnectionManager, 'getClient').mockReturnValue({
      getClusterSnapshot: async () => { throw new ProxmoxRequestError('unreachable', '/cluster/status', 'Connection refused'); },
    } as unknown as ProxmoxClient);

    const { createCollectors } = await import('../collector-factory');
    const controller = new AbortController();
    await using stack = new AsyncDisposableStack();
    const writes: ProxmoxCollectorStateWrite[] = [];
    const passedStore = { record: mock(async (write: ProxmoxCollectorStateWrite) => { writes.push(write); controller.abort(); }) };

    const config = createWorkerConfig({ proxmox: { enabled: true } });
    const { runners } = createCollectors(db as unknown as DatabaseClient, config, controller, stack, passedStore);
    await Promise.all(runners);
    getClient.mockRestore();

    expect(writes).toEqual([expect.objectContaining({ connectionId: '192.168.1.200', state: 'unreachable' })]);
  });

});

describe('recordProxmoxStartupState', () => {
  function makeStore() {
    return {
      record: mock(async () => {}),
      recordCollectingIfUnknown: mock(async () => {}),
      removeAllExcept: mock(async () => {}),
    };
  }

  beforeEach(() => {
    clearProxmoxEnv();
  });

  afterEach(() => {
    restoreEnv();
  });

  function configure() {
    process.env.PROXMOX_HOST = 'pve.lan';
    process.env.PROXMOX_PORT = '8007';
    process.env.PROXMOX_TOKEN_ID = 'root@pam!test';
    process.env.PROXMOX_TOKEN_SECRET = '12345678-1234-1234-1234-123456789012';
  }

  it('clears every row when no connection is set up, which the page reads as not set up', async () => {
    const { recordProxmoxStartupState } = await import('../collector-factory');
    const store = makeStore();

    await recordProxmoxStartupState(store, createWorkerConfig({ proxmox: { enabled: true } }));

    expect(store.removeAllExcept).toHaveBeenCalledWith([]);
    expect(store.record).not.toHaveBeenCalled();
  });

  it('records collector_off for a connection that is set up while the collector is disabled', async () => {
    configure();
    const { recordProxmoxStartupState } = await import('../collector-factory');
    const store = makeStore();

    await recordProxmoxStartupState(store, createWorkerConfig({ proxmox: { enabled: false } }));

    expect(store.removeAllExcept).toHaveBeenCalledWith(['pve.lan']);
    expect(store.record).toHaveBeenCalledWith({
      connectionId: 'pve.lan',
      host: 'pve.lan',
      port: 8007,
      state: 'collector_off',
      reason: null,
      lastSuccessAt: null,
    });
  });

  it('records collecting before the first poll when the collector runs, so the page waits instead of reading not set up', async () => {
    configure();
    const { recordProxmoxStartupState } = await import('../collector-factory');
    const store = makeStore();

    await recordProxmoxStartupState(store, createWorkerConfig({ proxmox: { enabled: true } }));

    expect(store.removeAllExcept).toHaveBeenCalledWith(['pve.lan']);
    expect(store.recordCollectingIfUnknown).toHaveBeenCalledWith({ connectionId: 'pve.lan', host: 'pve.lan', port: 8007 });
    expect(store.record).not.toHaveBeenCalled();
  });
});

describe('migrateThenRecordStartupState', () => {
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  function makeDeps() {
    return {
      db: createMockDb() as unknown as DatabaseClient,
      stateStore: {
        record: mock(async () => {}),
        recordCollectingIfUnknown: mock(async () => {}),
        removeAllExcept: mock(async () => {}),
      },
      workerConfig: createWorkerConfig({ proxmox: { enabled: true } }),
      runMigrations: mock(async (_db: DatabaseClient) => {}),
      recordProxmoxStartupState: mock(async (_store: unknown, _config: WorkerConfig) => {}),
    };
  }

  it('migrates the worker database and records the state in the worker store with the worker config', async () => {
    const { migrateThenRecordStartupState } = await import('../collector-factory');
    const deps = makeDeps();

    await migrateThenRecordStartupState(deps);

    expect(deps.runMigrations).toHaveBeenCalledTimes(1);
    expect(deps.runMigrations.mock.calls[0]?.[0]).toBe(deps.db);
    expect(deps.recordProxmoxStartupState).toHaveBeenCalledTimes(1);
    expect(deps.recordProxmoxStartupState.mock.calls[0]?.[0]).toBe(deps.stateStore);
    expect(deps.recordProxmoxStartupState.mock.calls[0]?.[1]).toBe(deps.workerConfig);
  });

  it('records the startup state only once the migrations have finished', async () => {
    const order: string[] = [];
    const { migrateThenRecordStartupState } = await import('../collector-factory');

    await migrateThenRecordStartupState({
      ...makeDeps(),
      runMigrations: async () => { order.push('migrations finished'); },
      recordProxmoxStartupState: async () => { order.push('startup state recorded'); },
    });

    expect(order).toEqual(['migrations finished', 'startup state recorded']);
  });

  it('records no startup state when the migrations fail', async () => {
    const failure = new Error('migration 052 failed');
    const deps = makeDeps();
    const { migrateThenRecordStartupState } = await import('../collector-factory');

    await expect(migrateThenRecordStartupState({
      ...deps,
      runMigrations: async () => { throw failure; },
    })).rejects.toBe(failure);

    expect(deps.recordProxmoxStartupState).not.toHaveBeenCalled();
  });

  it('logs a failed startup state write and lets the worker carry on', async () => {
    const { migrateThenRecordStartupState } = await import('../collector-factory');

    await migrateThenRecordStartupState({
      ...makeDeps(),
      recordProxmoxStartupState: async () => { throw new Error('connection reset'); },
    });

    expect(errorSpy).toHaveBeenCalledWith('[Worker] Failed to record the Proxmox collector state:', 'connection reset');
  });
});
