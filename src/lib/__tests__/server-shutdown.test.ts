import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';

const steps: string[] = [];
const closeAll = mock(() => {
  steps.push('database closed');
  return Promise.resolve();
});
await mock.module('@/lib/clients/database-client', () => ({ databaseConnectionManager: { closeAll } }));

const { default: startPlugin } = await import('../../../server/plugins/shutdown');
const { onShutdown } = await import('@/lib/server-shutdown');

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

describe('shutdown plugin', () => {
  const listenersBefore = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  Reflect.apply(startPlugin, undefined, []);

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
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });
  afterAll(() => {
    for (const [signal, before] of listenersBefore) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.off(signal, listener);
      }
    }
  });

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
