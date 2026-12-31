import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const queries: string[] = [];
const query = mock((sql: string) => {
  queries.push(sql);
  return sql.includes("SET agent_update_state = 'interrupted'") ? Promise.reject(new Error('database went away')) : Promise.resolve({ rows: [] });
});

await mock.module('@/lib/clients/database-client', () => ({
  databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => ({ query }) }), closeAll: () => Promise.resolve() },
}));
await mock.module('@/lib/config/database-config', () => ({ loadDatabaseConfig: () => ({}) }));
await mock.module('@/lib/config/auth-config', () => ({ enforceAuthConfig: () => undefined }));
await mock.module('@/lib/deploy/startup-recovery', () => ({ performStartupRecovery: () => Promise.resolve() }));
await mock.module('@/lib/git/git-token-auth', () => ({ backfillGitTokenHashes: () => Promise.resolve() }));
await mock.module('@/lib/image-updates/update-refresher', () => ({
  ImageUpdateRefresher: class {
    start = () => Promise.resolve();
    stop = () => undefined;
  },
}));

const cleanups: Array<() => void | Promise<void>> = [];
await mock.module('@/lib/server-shutdown', () => ({
  onShutdown: (cleanup: () => void | Promise<void>) => void cleanups.push(cleanup),
}));

describe('initServer', () => {
  let spies: Array<{ mockRestore: () => void }> = [];
  let logged: Mock<typeof console.error>;
  beforeEach(() => {
    logged = spyOn(console, 'error').mockImplementation(() => undefined);
    spies = [logged, spyOn(console, 'info').mockImplementation(() => undefined)];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  it('marks enrollments the last process left running as interrupted, even when the same step fails for agent updates', async () => {
    const { initServer } = await import('@/lib/server-init');
    initServer();
    await waitForCondition(() => logged.mock.calls.length > 0 && queries.some((sql) => sql.includes("SET tls_enrollment_state = 'interrupted'")));
    expect(logged.mock.calls).toEqual([['[Server] Agent update recovery failed:', new Error('database went away')]]);
  });

  it('stops its services at a shutdown', async () => {
    await import('@/lib/server-init');
    const { statsPollService } = await import('@/lib/database/subscription-service');
    const stop = spyOn(statsPollService, 'stop').mockImplementation(() => Promise.resolve());
    spies.push(stop);
    expect(cleanups).toHaveLength(1);
    await cleanups[0]?.();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
