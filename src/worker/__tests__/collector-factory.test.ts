import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import type { DatabaseClient } from '@/lib/clients/database-client';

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

describe('migrateThenClearOrphanStates', () => {
  let errorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  function makeDeps() {
    return {
      db: { id: 'test' } as unknown as DatabaseClient,
      stateStore: { removeOrphans: mock(() => Promise.resolve()) },
      runMigrations: mock((_db: DatabaseClient) => Promise.resolve()),
    };
  }

  it('migrates the worker database, then clears the state of removed connections in the worker store', async () => {
    const order: string[] = [];
    const deps = makeDeps();
    const { migrateThenClearOrphanStates } = await import('../collector-factory');

    await migrateThenClearOrphanStates({
      ...deps,
      runMigrations: (db) => { order.push('migrations finished'); expect(db).toBe(deps.db); return Promise.resolve(); },
      stateStore: { removeOrphans: () => { order.push('orphans cleared'); return Promise.resolve(); } },
    });

    expect(order).toEqual(['migrations finished', 'orphans cleared']);
  });

  it('clears nothing when the migrations fail', async () => {
    const failure = new Error('migration 055 failed');
    const deps = makeDeps();
    const { migrateThenClearOrphanStates } = await import('../collector-factory');

    await expect(migrateThenClearOrphanStates({ ...deps, runMigrations: () => Promise.reject(failure) })).rejects.toBe(failure);

    expect(deps.stateStore.removeOrphans).not.toHaveBeenCalled();
  });

  it('logs a failed sweep and lets the worker carry on', async () => {
    const { migrateThenClearOrphanStates } = await import('../collector-factory');

    await migrateThenClearOrphanStates({
      ...makeDeps(),
      stateStore: { removeOrphans: () => Promise.reject(new Error('connection reset')) },
    });

    expect(errorSpy).toHaveBeenCalledWith('[Worker] Failed to clear the state of removed Proxmox connections:', 'connection reset');
  });
});
