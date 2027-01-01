import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import type { DatabaseClient } from '@/lib/clients/database-client';
import { workerFetch } from '../collector-factory';

describe('workerFetch', () => {
  const savedEnv = process.env.WORKER_LOCALHOST_AGENT;
  const tls = { ca: 'PINNED', rejectUnauthorized: true };
  let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;

  beforeEach(() => {
    delete process.env.WORKER_LOCALHOST_AGENT;
    fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    if (savedEnv === undefined) delete process.env.WORKER_LOCALHOST_AGENT;
    else process.env.WORKER_LOCALHOST_AGENT = savedEnv;
  });

  it.each(['https://localhost:9090/health', 'http://localhost:9090/health'])('sends %s as it is without the setting', async (url) => {
    await workerFetch(url, { tls });
    expect(fetchSpy).toHaveBeenCalledWith(url, { tls });
  });

  it.each([
    'https://192.168.1.50:9090/health',
    'http://192.168.1.50:9090/health',
    'https://localhost.example.com:9090/health',
    'https://localhost:9090@192.168.1.50/health',
    'https://hlm-agent:9090/health',
  ])('sends %s as it is with the setting', async (url) => {
    process.env.WORKER_LOCALHOST_AGENT = 'hlm-agent';
    await workerFetch(url, { tls });
    expect(fetchSpy).toHaveBeenCalledWith(url, { tls });
  });

  it.each([
    ['https://localhost:9090/health', 'localhost'],
    ['https://127.0.0.1:9090/health', '127.0.0.1'],
    ['https://[::1]:9090/health', '::1'],
  ])('sends %s to the setting\'s name, and has the pinned certificate checked for %s without following a redirect', async (url, serverName) => {
    process.env.WORKER_LOCALHOST_AGENT = 'hlm-agent';
    await workerFetch(url, { redirect: 'follow', tls });
    expect(fetchSpy).toHaveBeenCalledWith('https://hlm-agent:9090/health', { redirect: 'manual', tls: { ...tls, serverName } });
  });

  it('sends a plain HTTP request to the setting\'s name', async () => {
    process.env.WORKER_LOCALHOST_AGENT = 'hlm-agent';
    await workerFetch('http://127.0.0.1:9090/stats/stream', { redirect: 'manual' });
    expect(fetchSpy).toHaveBeenCalledWith('http://hlm-agent:9090/stats/stream', { redirect: 'manual' });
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
