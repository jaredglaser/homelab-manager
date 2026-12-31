import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { BaseCollector } from '../base-collector';
import { mockSetTimeout } from '@/lib/test/mock-timers';

// Suppress console output during tests
const originalConsoleLog = console.log;
const originalConsoleError = console.error;

function createMockDb() {
  return {
    id: 'test',
    getPool: () => ({} as any),
    connect: mock(async () => {}),
    isConnected: () => true,
    close: mock(async () => {}),
  };
}

function createMockConfig(overrides?: Partial<any>) {
  return {
      docker: { enabled: true },
    collection: { interval: 1000 },
    agents: { allowInsecurePlaintext: true },
    ...overrides,
  };
}

// --- Concrete test subclass ---

class TestCollector extends BaseCollector {
  readonly name = 'TestCollector';
  collectFn: () => Promise<void> = async () => {};

  protected async collect(): Promise<void> {
    return this.collectFn();
  }

  testDebugLog(message: string) {
    this.debugLog(message);
  }

  testDbDebugLog(message: string) {
    this.dbDebugLog(message);
  }

  testUseDatabase<T>(work: () => Promise<T>, options?: { timeLimit?: boolean }) {
    return this.useDatabase(work, options);
  }

  testResetBackoff() {
    this.resetBackoff();
  }

  getSignal(): AbortSignal {
    return this.signal;
  }
}

describe('BaseCollector', () => {
  describe('database calls', () => {
    const away = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    const refused = () => Promise.reject(Object.assign(new Error('no such table'), { code: '42P01' }));
    const failure = (work: Promise<unknown>) => work.then(() => 'no error', (err: unknown) => (err as Error).message);
    let info: ReturnType<typeof spyOn<Console, 'info'>>;

    beforeEach(() => {
      info = spyOn(console, 'info').mockImplementation(() => undefined);
    });
    afterEach(() => {
      info.mockRestore();
    });

    it('logs one line per outage and one when the database answers again', async () => {
      const collector = new TestCollector(undefined, undefined);

      const lost = '[TestCollector] The database does not answer, so new data is lost until it is back: connect ECONNREFUSED';
      for (const back of [() => Promise.resolve('rows'), refused]) {
        for (let i = 0; i < 3; i++) expect(await failure(collector.testUseDatabase(away))).toBe('connect ECONNREFUSED');
        await failure(collector.testUseDatabase(back));
        await failure(collector.testUseDatabase(back));
      }

      expect((console.error as ReturnType<typeof mock>).mock.calls).toEqual([[lost], [lost]]);
      expect(info.mock.calls).toEqual([['[TestCollector] The database answers again'], ['[TestCollector] The database answers again']]);
    });

    it('gives up on a query without an answer after the time limit, unless told to wait', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const collector = new TestCollector(undefined, undefined);
        const late = Promise.withResolvers<string>();

        expect(await failure(collector.testUseDatabase(() => late.promise))).toContain('did not answer within 5 seconds');
        const patient = collector.testUseDatabase(() => late.promise, { timeLimit: false });
        late.resolve('rows');
        expect(await patient).toBe('rows');
      } finally {
        timers.restore();
      }
    });

    it('goes on after a cycle that ended because the database is away, without another log line', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(undefined, undefined, controller);
        let cycles = 0;
        collector.collectFn = async () => {
          if (++cycles === 4) controller.abort();
          else await collector.testUseDatabase(away);
        };
        await collector.run();

        expect(cycles).toBe(4);
        expect((console.error as ReturnType<typeof mock>).mock.calls).toHaveLength(1);
      } finally {
        timers.restore();
      }
    });
  });

  let db: ReturnType<typeof createMockDb>;
  let config: ReturnType<typeof createMockConfig>;

  beforeEach(() => {
    db = createMockDb();
    config = createMockConfig();
    // Suppress console output during tests
    console.log = mock(() => {});
    console.error = mock(() => {});
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
  });

  describe('lifecycle', () => {
    it('should stop when abort signal fires', async () => {
      const controller = new AbortController();
      const collector = new TestCollector(db as any, config, controller);

      let collectCount = 0;
      collector.collectFn = async () => {
        collectCount++;
        // Abort after first collection
        controller.abort(new DOMException('Shutdown', 'AbortError'));
      };

      await collector.run();
      expect(collectCount).toBe(1);
    });

    it('should stop when stop() is called', async () => {
      const collector = new TestCollector(db as any, config);

      collector.collectFn = async () => {
        collector.stop();
      };

      await collector.run();
      expect(collector.getSignal().aborted).toBe(true);
    });

    it('should implement AsyncDisposable', async () => {
      const collector = new TestCollector(db as any, config);
      expect(Symbol.asyncDispose in collector).toBe(true);

      await collector[Symbol.asyncDispose]();
      expect(collector.getSignal().aborted).toBe(true);
    });

    it('should handle dispose being called multiple times', async () => {
      const collector = new TestCollector(db as any, config);
      await collector[Symbol.asyncDispose]();
      await collector[Symbol.asyncDispose](); // Should not throw
    });
  });

  describe('error recovery', () => {
    it('should retry on errors and back off', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(db as any, config, controller);

        let callCount = 0;
        collector.collectFn = async () => {
          callCount++;
          if (callCount === 1) {
            throw new Error('Connection failed');
          }
          // Second call means we survived the backoff - abort now
          controller.abort(new DOMException('Done', 'AbortError'));
        };

        await collector.run();
        expect(callCount).toBe(2);
        // error #1 backoff: baseMs 500 * 2^1
        expect(timers.delays).toEqual([1000]);
      } finally {
        timers.restore();
      }
    });

    it('backs off and runs again when a cycle throws an AbortError the lifecycle did not cause', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(db as any, config, controller);

        let callCount = 0;
        collector.collectFn = async () => {
          callCount++;
          if (callCount === 1) {
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          controller.abort(new DOMException('Done', 'AbortError'));
        };

        await collector.run();
        expect(callCount).toBe(2);
        expect(timers.delays).toEqual([1000]);
      } finally {
        timers.restore();
      }
    });

    it('stops without a retry when a cycle throws the AbortError of a lifecycle abort', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(db as any, config, controller);

        let callCount = 0;
        collector.collectFn = async () => {
          callCount++;
          controller.abort(new DOMException('Shutdown', 'AbortError'));
          throw controller.signal.reason;
        };

        await collector.run();
        expect(callCount).toBe(1);
        expect(timers.delays).toEqual([]);
      } finally {
        timers.restore();
      }
    });

    it('abort during the backoff sleep cancels the sleep', async () => {
      let sleepScheduled!: () => void;
      const scheduled = new Promise<void>((resolve) => { sleepScheduled = resolve; });
      const timers = mockSetTimeout({ onSchedule: () => sleepScheduled() });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(db as any, config, controller);

        let callCount = 0;
        collector.collectFn = async () => {
          callCount++;
          throw new Error('Connection failed');
        };

        const runPromise = collector.run();
        await scheduled;
        controller.abort(new DOMException('Done', 'AbortError'));
        await runPromise;
        expect(callCount).toBe(1);
        expect(timers.delays).toEqual([1000]);
      } finally {
        timers.restore();
      }
    });

    it('backs off after a clean but unexpectedly fast return', async () => {
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        const controller = new AbortController();
        const collector = new TestCollector(db as any, config, controller);

        let callCount = 0;
        collector.collectFn = async () => {
          callCount++;
          // First cycle returns cleanly and almost instantly (< MIN_HEALTHY_CYCLE_MS),
          // which must throttle rather than hot-loop. Abort on the next cycle.
          if (callCount >= 2) {
            controller.abort(new DOMException('Done', 'AbortError'));
          }
        };

        await collector.run();
        expect(callCount).toBe(2);
        // clean-but-fast cycle is throttled like error #1: baseMs 500 * 2^1
        expect(timers.delays).toEqual([1000]);
      } finally {
        timers.restore();
      }
    });

    it('reconnects immediately after a healthy-length cycle', async () => {
      const controller = new AbortController();
      const collector = new TestCollector(db as any, config, controller);

      // Make the first cycle appear to last >= MIN_HEALTHY_CYCLE_MS so it takes
      // the immediate-reconnect path (no backoff).
      const originalNow = performance.now;
      let nowCall = 0;
      performance.now = () => {
        nowCall += 1;
        return nowCall === 1 ? 0 : 5000;
      };

      let callCount = 0;
      collector.collectFn = async () => {
        callCount++;
        if (callCount >= 2) {
          controller.abort(new DOMException('Done', 'AbortError'));
        }
      };

      try {
        await collector.run();
      } finally {
        performance.now = originalNow;
      }
      expect(callCount).toBe(2);
    });
  });

  describe('debug logging', () => {
    it('should not emit debug logs by default', async () => {
      const collector = new TestCollector(db as any, config);
      const logged: string[] = [];
      console.log = (...args: unknown[]) => { logged.push(String(args[0])); };

      collector.testDebugLog('[TestCollector] Debug message');

      expect(logged).not.toContain('[TestCollector] Debug message');

      await collector[Symbol.asyncDispose]();
    });

    it('should emit debug logs when docker debug logging is enabled', async () => {
      const collector = new TestCollector(db as any, config);
      collector.dockerDebugLogging = true;
      const logged: string[] = [];
      console.log = (...args: unknown[]) => { logged.push(String(args[0])); };

      collector.testDebugLog('[TestCollector] Debug message');

      expect(logged).toContain('[TestCollector] Debug message');

      await collector[Symbol.asyncDispose]();
    });

    it('should stop emitting debug logs when docker debug logging is disabled', async () => {
      const collector = new TestCollector(db as any, config);
      collector.dockerDebugLogging = true;
      collector.dockerDebugLogging = false;
      const logged: string[] = [];
      console.log = (...args: unknown[]) => { logged.push(String(args[0])); };

      collector.testDebugLog('[TestCollector] Debug message');

      expect(logged).not.toContain('[TestCollector] Debug message');

      await collector[Symbol.asyncDispose]();
    });

    it('should not emit db debug logs by default', async () => {
      const collector = new TestCollector(db as any, config);
      const logged: string[] = [];
      console.log = (...args: unknown[]) => { logged.push(String(args[0])); };

      collector.testDbDebugLog('[TestCollector] DB flush');

      expect(logged).not.toContain('[TestCollector] DB flush');

      await collector[Symbol.asyncDispose]();
    });

    it('should emit db debug logs when db flush debug logging is enabled', async () => {
      const collector = new TestCollector(db as any, config);
      collector.dbFlushDebugLogging = true;
      const logged: string[] = [];
      console.log = (...args: unknown[]) => { logged.push(String(args[0])); };

      collector.testDbDebugLog('[TestCollector] DB flush');

      expect(logged).toContain('[TestCollector] DB flush');

      await collector[Symbol.asyncDispose]();
    });
  });

  describe('resetBackoff', () => {
    it('should reset the consecutive error counter', async () => {
      const collector = new TestCollector(db as any, config);
      // Just verify it doesn't throw
      collector.testResetBackoff();
      await collector[Symbol.asyncDispose]();
    });
  });
});
