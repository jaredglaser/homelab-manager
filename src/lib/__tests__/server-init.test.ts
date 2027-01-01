import { afterAll, beforeAll, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';

const QUERY_JOBS: Array<[job: string, sqlPart: string]> = [
  ['Deploy recovery', "SET status = 'failed'"],
  ['Finishing interrupted stack removals', 'post_success = $1'],
  ['Agent update recovery', "SET agent_update_state = 'interrupted'"],
  ['Certificate enrollment recovery', "SET tls_enrollment_state = 'interrupted'"],
];
const JOBS = [...QUERY_JOBS.map(([job]) => job), 'Git token hash backfill', 'Starting the image update checks'];
const FAILURES = 3;
const failuresLeft = new Map(JOBS.map((job) => [job, FAILURES]));
const jobsRun: string[] = [];
const everythingRan = Promise.withResolvers<undefined>();

function run(job: string): Promise<void> {
  const left = failuresLeft.get(job) ?? 0;
  failuresLeft.set(job, left - 1);
  if (left > 0) return Promise.reject(new Error('not ready'));
  jobsRun.push(job);
  if (jobsRun.length === JOBS.length) everythingRan.resolve(undefined);
  return Promise.resolve();
}

const query = mock(async (sql: string) => {
  const job = QUERY_JOBS.find(([, sqlPart]) => sql.includes(sqlPart));
  if (job) await run(job[0]);
  return { rows: [] };
});
const getClient = mock(() => Promise.resolve({ getPool: () => ({ query }) }));
getClient.mockImplementationOnce(() => Promise.reject(new Error('connect ECONNREFUSED')));
const settingProblems = mock((): string[] => []);
settingProblems.mockImplementationOnce(() => ['MASTER_KEY_FILE cannot be read.']);
const stopImageUpdateChecks = mock(() => undefined);

await mock.module('@/lib/clients/database-client', () => ({ databaseConnectionManager: { getClient, closeAll: () => Promise.resolve() } }));
await mock.module('@/lib/config/database-config', () => ({ loadDatabaseConfig: () => ({}) }));
await mock.module('@/lib/config/auth-config', () => ({ enforceAuthConfig: () => undefined, signInSettingProblems: () => [] }));
await mock.module('@/lib/config/setting-problems', () => ({ settingProblems }));
await mock.module('@/lib/git/git-token-auth', () => ({ backfillGitTokenHashes: () => run('Git token hash backfill') }));
await mock.module('@/lib/image-updates/update-refresher', () => ({
  ImageUpdateRefresher: class {
    start = () => run('Starting the image update checks');
    stop = stopImageUpdateChecks;
  },
}));

const cleanups: Array<() => void | Promise<void>> = [];
await mock.module('@/lib/server-shutdown', () => ({
  onShutdown: (cleanup: () => void | Promise<void>) => void cleanups.push(cleanup),
}));

const { default: startPlugin } = await import('../../../server/plugins/background-services');
const { DeployWatchdog } = await import('@/lib/deploy/deploy-watchdog');
const pageWindow = globalThis.window;

describe('background services plugin', () => {
  let timers: TimerMock;
  let logged: Mock<typeof console.error>;
  let info: Mock<typeof console.info>;
  let startWatchdog: Mock<typeof DeployWatchdog.prototype.start>;
  let stopWatchdog: Mock<typeof DeployWatchdog.prototype.stop>;

  beforeAll(() => {
    logged = spyOn(console, 'error').mockImplementation(() => undefined);
    info = spyOn(console, 'info').mockImplementation(() => undefined);
    startWatchdog = spyOn(DeployWatchdog.prototype, 'start').mockImplementation(() => undefined);
    stopWatchdog = spyOn(DeployWatchdog.prototype, 'stop').mockImplementation(() => undefined);
    timers = mockSetTimeout({ fireImmediately: true });
    Reflect.set(globalThis, 'window', undefined);
  });
  afterAll(() => {
    Reflect.set(globalThis, 'window', pageWindow);
    timers.restore();
    startWatchdog.mockRestore();
    stopWatchdog.mockRestore();
    logged.mockRestore();
    info.mockRestore();
  });

  it('runs each job once without a page, and tries again while a setting, the database or its tables are not ready', async () => {
    Reflect.apply(startPlugin, undefined, []);
    await everythingRan.promise;
    const { initServer } = await import('@/lib/server-init');
    initServer();

    expect(getClient).toHaveBeenCalledTimes(2);
    expect(startWatchdog).toHaveBeenCalledTimes(1);
    expect(jobsRun.sort()).toEqual([...JOBS].sort());
    const retried = (what: string, seconds: number, why: string) => `[Server] ${what} failed, trying again in ${seconds} seconds: ${why}`;
    expect(logged.mock.calls.map(([line]) => String(line)).sort()).toEqual([
      retried('The start of the background work', 2, 'MASTER_KEY_FILE cannot be read.'),
      retried('The start of the background work', 4, 'connect ECONNREFUSED'),
      ...JOBS.flatMap((job) => [2, 4, 8].map((seconds) => retried(job, seconds, 'not ready'))),
    ].sort());
  });

  it('stops its services at a shutdown', async () => {
    await import('@/lib/server-init');
    const { statsPollService } = await import('@/lib/database/subscription-service');
    const stop = spyOn(statsPollService, 'stop').mockImplementation(() => Promise.resolve());
    expect(cleanups).toHaveLength(1);
    await cleanups[0]?.();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stopWatchdog).toHaveBeenCalledTimes(1);
    expect(stopImageUpdateChecks).toHaveBeenCalledTimes(1);
    stop.mockRestore();
  });

  it('keeps the web server running when the background work cannot start at all', async () => {
    const { initServer } = await import('@/lib/server-init');
    const failure = new Error('watchdog broke');
    startWatchdog.mockImplementationOnce(() => { throw failure; });
    const reported = Promise.withResolvers<unknown[]>();
    logged.mockImplementationOnce((...args: unknown[]) => reported.resolve(args));
    globalThis.backgroundServicesStarted = undefined;

    initServer();

    expect(await reported.promise).toEqual(['[Server] Background work could not start:', failure]);
  });
});
