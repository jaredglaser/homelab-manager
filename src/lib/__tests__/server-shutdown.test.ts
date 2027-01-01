import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';

const steps: string[] = [];
const closeAll = mock(() => {
  steps.push('database closed');
  return Promise.resolve();
});
await mock.module('@/lib/clients/database-client', () => ({ databaseConnectionManager: { closeAll } }));

const { default: startPlugin } = await import('../../../server/plugins/shutdown');
const { onShutdown } = await import('@/lib/server-shutdown');
const { finishBeforeExit } = await import('@/lib/running-work');

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

describe('shutdown plugin', () => {
  const listenersBefore = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  let spies: Array<{ mockRestore: () => void }> = [];
  let exited: Promise<unknown>;

  beforeEach(() => {
    steps.length = 0;
    const exit = Promise.withResolvers<unknown>();
    exited = exit.promise;
    spies = [
      spyOn(console, 'info').mockImplementation(() => undefined),
      spyOn(console, 'error').mockImplementation(() => undefined),
      spyOn(process, 'exit').mockImplementation((code) => {
        steps.push(`exit ${code}`);
        exit.resolve(code);
        return undefined as never;
      }),
    ];
    Reflect.apply(startPlugin, undefined, []);
  });
  afterEach(() => {
    jest.useRealTimers();
    for (const spy of spies) spy.mockRestore();
    for (const [signal, before] of listenersBefore) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.off(signal, listener);
      }
    }
  });

  async function passTimeUntilExit(): Promise<number> {
    let passed = 0;
    while (!steps.some((step) => step.startsWith('exit')) && passed < 10_000) {
      jest.advanceTimersByTime(100);
      passed += 100;
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    return passed;
  }

  it.each(SIGNALS)('closes the database and exits on %s, although no page was opened', async (signal) => {
    process.emit(signal);
    await exited;
    expect(steps).toEqual(['database closed', 'exit 0']);
  });

  it('exits with an error when the database connections cannot be closed', async () => {
    closeAll.mockImplementationOnce(() => Promise.reject(new Error('already closed')));
    process.emit('SIGTERM');
    await exited;
    expect(steps).toEqual(['exit 1']);
  });

  it('lets a push and the deploy it starts finish first, and ignores a second signal', async () => {
    const push = Promise.withResolvers<undefined>();
    const deploy = Promise.withResolvers<undefined>();
    const answered = finishBeforeExit(
      push.promise.then(() => {
        steps.push('push stored');
        void finishBeforeExit(deploy.promise.then(() => void steps.push('deploy recorded')));
      }),
    );
    process.emit('SIGTERM');
    process.emit('SIGTERM');
    push.resolve(undefined);
    await answered;
    expect(steps).toEqual(['push stored']);
    deploy.resolve(undefined);
    await exited;
    expect(steps).toEqual(['push stored', 'deploy recorded', 'database closed', 'exit 0']);
  });

  it('cuts off work that takes too long, and still closes the database', async () => {
    jest.useFakeTimers();
    const deploy = Promise.withResolvers<undefined>();
    const work = finishBeforeExit(deploy.promise);
    process.emit('SIGTERM');
    expect(await passTimeUntilExit()).toBeLessThan(6_000);
    expect(steps).toEqual(['database closed', 'exit 0']);
    deploy.resolve(undefined);
    await work;
  });

  it('exits when the database hangs and its connections never close', async () => {
    jest.useFakeTimers();
    closeAll.mockImplementationOnce(() => Promise.withResolvers<undefined>().promise);
    process.emit('SIGTERM');
    expect(await passTimeUntilExit()).toBeLessThan(3_000);
    expect(steps).toEqual(['exit 1']);
  });

  it('waits for the added cleanup before it closes the database', async () => {
    onShutdown(async () => {
      await Promise.resolve();
      steps.push('services stopped');
    });
    process.emit('SIGTERM');
    await exited;
    expect(steps).toEqual(['services stopped', 'database closed', 'exit 0']);
  });
});
