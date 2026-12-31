import { afterAll, beforeAll, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';

const RECOVERIES = ["SET status = 'failed'", "SET agent_update_state = 'interrupted'", "SET tls_enrollment_state = 'interrupted'"];
const jobsRun: string[] = [];
const failOnce = new Set([RECOVERIES[1]]);
const everythingRan = Promise.withResolvers<undefined>();
const ran = (what: string) => {
  jobsRun.push(what);
  if (jobsRun.length === RECOVERIES.length + 2) everythingRan.resolve(undefined);
};

const query = mock((sql: string) => {
  const recovery = RECOVERIES.find((part) => sql.includes(part));
  if (recovery && failOnce.delete(recovery)) return Promise.reject(new Error('relation "managed_hosts" does not exist'));
  if (recovery) ran(recovery);
  return Promise.resolve({ rows: [] });
});
const getClient = mock(() => Promise.resolve({ getPool: () => ({ query }) }));
getClient.mockImplementationOnce(() => Promise.reject(new Error('connect ECONNREFUSED')));

await mock.module('@/lib/clients/database-client', () => ({ databaseConnectionManager: { getClient, closeAll: () => Promise.resolve() } }));
await mock.module('@/lib/config/database-config', () => ({ loadDatabaseConfig: () => ({}) }));
await mock.module('@/lib/config/auth-config', () => ({ enforceAuthConfig: () => undefined, signInSettingProblems: () => [] }));
await mock.module('@/lib/config/setting-problems', () => ({ settingProblems: () => [] }));
await mock.module('@/lib/git/git-token-auth', () => ({
  backfillGitTokenHashes: () => {
    ran('git token hashes');
    return Promise.resolve();
  },
}));
await mock.module('@/lib/image-updates/update-refresher', () => ({
  ImageUpdateRefresher: class {
    start = () => {
      ran('image update checks');
      return Promise.resolve();
    };
    stop = () => undefined;
  },
}));

const cleanups: Array<() => void | Promise<void>> = [];
await mock.module('@/lib/server-shutdown', () => ({
  onShutdown: (cleanup: () => void | Promise<void>) => void cleanups.push(cleanup),
}));

const { default: startPlugin } = await import('../../../server/plugins/background-services');
const pageWindow = globalThis.window;

describe('background services plugin', () => {
  let timers: TimerMock;
  let logged: Mock<typeof console.error>;
  let info: Mock<typeof console.info>;

  beforeAll(() => {
    logged = spyOn(console, 'error').mockImplementation(() => undefined);
    info = spyOn(console, 'info').mockImplementation(() => undefined);
    timers = mockSetTimeout({ fireImmediately: true });
    Reflect.set(globalThis, 'window', undefined);
  });
  afterAll(() => {
    Reflect.set(globalThis, 'window', pageWindow);
    timers.restore();
    logged.mockRestore();
    info.mockRestore();
  });

  it('runs each job once without a page, also when the database or its tables are not ready at first', async () => {
    Reflect.apply(startPlugin, undefined, []);
    await everythingRan.promise;
    const { initServer } = await import('@/lib/server-init');
    initServer();

    expect(getClient).toHaveBeenCalledTimes(2);
    expect(jobsRun.sort()).toEqual([...RECOVERIES, 'git token hashes', 'image update checks'].sort());
    expect(logged.mock.calls).toEqual([
      ['[Server] The start of the background work failed, trying again in 2 seconds: connect ECONNREFUSED'],
      ['[Server] Agent update recovery failed, trying again in 2 seconds: relation "managed_hosts" does not exist'],
    ]);
  });

  it('stops its services at a shutdown', async () => {
    await import('@/lib/server-init');
    const { statsPollService } = await import('@/lib/database/subscription-service');
    const stop = spyOn(statsPollService, 'stop').mockImplementation(() => Promise.resolve());
    expect(cleanups).toHaveLength(1);
    await cleanups[0]?.();
    expect(stop).toHaveBeenCalledTimes(1);
    stop.mockRestore();
  });
});
