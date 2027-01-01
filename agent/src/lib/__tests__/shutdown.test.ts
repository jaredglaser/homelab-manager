import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { exitOnShutdownSignals, finishBeforeExit } from '../shutdown';

describe('exitOnShutdownSignals', () => {
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const listenersBefore = new Map(signals.map((signal) => [signal, process.listeners(signal)]));
  const steps: string[] = [];
  let spies: Array<{ mockRestore: () => void }> = [];
  let exited: Promise<unknown>;

  beforeEach(() => {
    steps.length = 0;
    const exit = Promise.withResolvers<undefined>();
    exited = exit.promise;
    spies = [
      spyOn(console, 'info').mockImplementation(() => undefined),
      spyOn(process, 'exit').mockImplementation((code) => {
        steps.push(`exit ${code}`);
        exit.resolve(undefined);
        return undefined as never;
      }),
    ];
    exitOnShutdownSignals(() => undefined);
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
    for (const [signal, before] of listenersBefore) {
      for (const listener of process.listeners(signal)) {
        if (!before.includes(listener)) process.off(signal, listener);
      }
    }
  });

  it('waits for work that starts while it waits, also after work that failed', async () => {
    const first = Promise.withResolvers<undefined>();
    const second = Promise.withResolvers<undefined>();
    const failed = finishBeforeExit(first.promise).catch(() => {
      steps.push('first failed');
      void finishBeforeExit(second.promise).then(() => steps.push('second done'));
    });
    process.emit('SIGTERM');
    first.reject(new Error('compose failed'));
    await failed;
    second.resolve(undefined);
    await exited;
    expect(steps).toEqual(['first failed', 'second done', 'exit 0']);
  });

  it('exits once when a second signal arrives', async () => {
    const work = Promise.withResolvers<undefined>();
    void finishBeforeExit(work.promise);
    process.emit('SIGTERM');
    process.emit('SIGINT');
    work.resolve(undefined);
    await exited;
    expect(console.info).toHaveBeenCalledTimes(2);
    expect(steps).toEqual(['exit 0']);
  });
});
