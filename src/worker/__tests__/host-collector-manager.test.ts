import { describe, it, expect, mock, spyOn, beforeEach, afterEach, type Mock } from 'bun:test';
import { generateKeyPair, jwtVerify } from 'jose';
import type { DatabaseClient } from '@/lib/clients/database-client';
import { fakePool } from '@/lib/test/fake-pool';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';
import { hostSigner } from '@/lib/hosts/host-signer';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { NewContainerEvent } from '@/lib/database/repositories/docker-container-event-repository';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import { ContainerInventoryCollector } from '../collectors/container-inventory-collector';
import {
  defaultHostCollectorFactory,
  HostCollectorManager,
  type HostCollectorBundle,
  type HostCollectorFactory,
} from '../host-collector-manager';
import type { BaseCollector } from '@/worker/collectors/base-collector';

const originalConsoleInfo = console.info;
const originalConsoleError = console.error;
const originalConsoleLog = console.log;

function makeWorkerConfig(overrides?: Partial<WorkerConfig>): WorkerConfig {
  const base: WorkerConfig = {
    docker: { enabled: true },
    collection: { interval: 1000 },
    // Most tests exercise collection itself; plaintext http agents are the
    // historical fixture shape, so insecure collection is allowed by default.
    agents: { allowInsecurePlaintext: true },
  } as WorkerConfig;
  return { ...base, ...(overrides ?? {}) } as WorkerConfig;
}

function makeHost(name: string, overrides?: Partial<ManagedHost>): ManagedHost {
  return {
    id: 1,
    name,
    agentUrl: `http://${name}:9090`,
    capabilities: { docker: true, zfs: false },
    agentVersion: null,
    agentImage: null,
    agentImageTag: null,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    status: 'healthy',
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSweptAt: null,
    agentUpdate: null,
    tlsEnrollment: null,
    ...overrides,
  };
}

interface FakeCollector extends BaseCollector {
  resolveRunner: () => void;
  rejectRunner: (err: Error) => void;
  stopped: boolean;
}

function makeFakeCollector(name: string): { collector: FakeCollector; runner: Promise<void> } {
  let resolveRunner!: () => void;
  let rejectRunner!: (err: Error) => void;
  const runner = new Promise<void>((res, rej) => {
    resolveRunner = res;
    rejectRunner = rej;
  });
  const fake = {
    name,
    stopped: false,
    resolveRunner,
    rejectRunner,
    run: () => runner,
    stop: function (this: FakeCollector) { this.stopped = true; },
    [Symbol.asyncDispose]: async function (this: FakeCollector) { this.stopped = true; },
  } as unknown as FakeCollector;
  return { collector: fake, runner };
}

interface FactoryCall {
  hostName: string;
  signer: () => Promise<string>;
  controller: AbortController;
  caCertPem: string | null;
}

function makeFactory(): { factory: HostCollectorFactory; calls: FactoryCall[]; created: FakeCollector[] } {
  const calls: FactoryCall[] = [];
  const created: FakeCollector[] = [];
  const factory: HostCollectorFactory = (host, signer, controller, stack, caCertPem) => {
    calls.push({ hostName: host.name, signer, controller, caCertPem });
    const { collector, runner } = makeFakeCollector(`fake-${host.name}`);
    stack.use(collector);
    created.push(collector);
    const bundle: HostCollectorBundle = {
      collectors: [collector],
      runners: [runner],
    };
    // resolve immediately when controller aborts so removeHost finishes
    controller.signal.addEventListener('abort', () => collector.resolveRunner(), { once: true });
    return bundle;
  };
  return { factory, calls, created };
}

const okSigner = async (_n: string) => async () => 'mock-jwt';

describe('HostCollectorManager', () => {
  let controller: AbortController;

  beforeEach(() => {
    console.info = mock(() => {});
    console.error = mock(() => {});
    console.log = mock(() => {});
    controller = new AbortController();
  });

  afterEach(() => {
    console.info = originalConsoleInfo;
    console.error = originalConsoleError;
    console.log = originalConsoleLog;
    controller.abort();
  });

  it('adds collectors for hosts present at first reconcile', async () => {
    const { factory, calls } = makeFactory();
    const hosts = [makeHost('a'), makeHost('b')];
    const getSigner = mock(async (n: string) => async () => `jwt-${n}`);

    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      getSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();

    expect(calls.map((c) => c.hostName).sort()).toEqual(['a', 'b']);
    expect(manager.hostNames().sort()).toEqual(['a', 'b']);
    expect(manager.collectors()).toHaveLength(2);

    await manager[Symbol.asyncDispose]();
  });

  it('removes collectors for hosts that disappear', async () => {
    const { factory, created } = makeFactory();
    let hosts = [makeHost('a'), makeHost('b')];
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      async (n) => async () => `jwt-${n}`,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(manager.hostNames().sort()).toEqual(['a', 'b']);

    // Drop b
    hosts = [makeHost('a')];
    await manager.reconcile();

    expect(manager.hostNames()).toEqual(['a']);
    // The fake collector for 'b' should have been disposed
    expect(created.find((c) => c.name === 'fake-b')?.stopped).toBe(true);

    await manager[Symbol.asyncDispose]();
  });

  it('recreates a host when agentUrl changes', async () => {
    const { factory, calls, created } = makeFactory();
    let hosts = [makeHost('a', { agentUrl: 'http://a:9090' })];
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(calls).toHaveLength(1);

    // change url
    hosts = [makeHost('a', { agentUrl: 'http://a:9999' })];
    await manager.reconcile();

    // Should have created a second fake (after disposing the first)
    expect(calls).toHaveLength(2);
    expect(created[0].stopped).toBe(true);
    expect(created[1].stopped).toBe(false);

    await manager[Symbol.asyncDispose]();
  });

  it('recreates a host when capabilities change', async () => {
    const { factory, calls } = makeFactory();
    let hosts = [makeHost('a', { capabilities: { docker: true, zfs: false } })];
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(calls).toHaveLength(1);

    hosts = [makeHost('a', { capabilities: { docker: true, zfs: true } })];
    await manager.reconcile();

    expect(calls).toHaveLength(2);

    await manager[Symbol.asyncDispose]();
  });

  it('recreates a host when its pinned certificate changes', async () => {
    const { factory, calls, created } = makeFactory();
    let hosts = [makeHost('a', { agentUrl: 'https://a:9090' })];
    let cert: string | null = 'CERT-A';
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => cert,
      factory,
    );

    await manager.reconcile();
    expect(calls).toHaveLength(1);
    expect(calls[0].caCertPem).toBe('CERT-A');

    cert = 'CERT-B';
    await manager.reconcile();

    expect(calls).toHaveLength(2);
    expect(calls[1].caCertPem).toBe('CERT-B');
    expect(created[0].stopped).toBe(true);
    expect(created[1].stopped).toBe(false);

    await manager[Symbol.asyncDispose]();
  });

  it('keeps collectors when the pinned certificate is unchanged', async () => {
    const { factory, calls } = makeFactory();
    let hosts = [makeHost('a', { agentUrl: 'https://a:9090' })];
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => 'CERT-A',
      factory,
    );

    await manager.reconcile();
    hosts = [makeHost('a', { agentUrl: 'https://a:9090', status: 'unhealthy' })];
    await manager.reconcile();

    expect(calls).toHaveLength(1);

    await manager[Symbol.asyncDispose]();
  });

  it('starts and keeps the collectors of a plain HTTP host while certificates cannot be read', async () => {
    const { factory, calls, created } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      () => Promise.resolve([makeHost('a'), makeHost('b', { agentUrl: 'https://b:9090' })]),
      okSigner,
      () => Promise.reject(new Error('connection terminated')),
      factory,
    );

    for (let round = 0; round < 2; round++) {
      expect(await manager.reconcile().then(() => 'reconciled', (err: unknown) => String(err))).toStartWith('Error: Could not read the certificate of b');
    }

    expect(calls.map(({ hostName, caCertPem }) => [hostName, caCertPem])).toEqual([['a', null]]);
    expect(created[0].stopped).toBe(false);

    await manager[Symbol.asyncDispose]();
  });

  it('rejects when the certificate of a host cannot be read, starts the other hosts, and starts that host on the next reconcile', async () => {
    const { factory, calls } = makeFactory();
    const hosts = [makeHost('a'), makeHost('b')].map((host) => ({ ...host, agentUrl: host.agentUrl.replace('http:', 'https:') }));
    let failing = true;

    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      (name) => (failing && name === 'a' ? Promise.reject(new Error('timeout exceeded')) : Promise.resolve('PEM')),
      factory,
    );

    expect(await manager.reconcile().then(() => 'reconciled', (err: unknown) => String(err))).toBe(
      'Error: Could not read the certificate of a: Reading the pinned certificate failed: timeout exceeded',
    );
    expect(calls.map((c) => c.hostName)).toEqual(['b']);

    failing = false;
    await manager.reconcile();
    expect(calls.map((c) => c.hostName)).toEqual(['b', 'a']);

    await manager[Symbol.asyncDispose]();
  });

  it('rejects, starting no collectors, when findAllHosts throws', async () => {
    const { factory, calls } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => { throw new Error('db down'); },
      okSigner,
      async () => null,
      factory,
    );

    expect(await manager.reconcile().then(() => 'reconciled', (err: unknown) => String(err))).toBe(
      'Error: Could not list the managed hosts: db down',
    );
    expect(calls).toHaveLength(0);

    await manager[Symbol.asyncDispose]();
  });

  it('skips hosts when no requested capability is enabled', async () => {
    const { factory, calls } = makeFactory();
    // Worker docker disabled, host has only docker capability
    const hosts = [makeHost('a', { capabilities: { docker: true, zfs: false } })];
    const manager = new HostCollectorManager(
      makeWorkerConfig({ docker: { enabled: false } } as Partial<WorkerConfig>),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(calls).toHaveLength(0);
    expect(manager.hostNames()).toEqual([]);

    await manager[Symbol.asyncDispose]();
  });

  it('serialises concurrent reconcile calls', async () => {
    const { factory, calls } = makeFactory();
    let resolveFind!: () => void;
    const blocked = new Promise<void>((r) => { resolveFind = r; });
    const findAll = mock(async () => {
      await blocked;
      return [makeHost('a')];
    });

    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      findAll as () => Promise<ManagedHost[]>,
      okSigner,
      async () => null,
      factory,
    );

    const r1 = manager.reconcile();
    const r2 = manager.reconcile();

    resolveFind();
    await Promise.all([r1, r2]);

    // Both reconciles complete, no double-add
    expect(calls).toHaveLength(1);
    expect(manager.hostNames()).toEqual(['a']);

    await manager[Symbol.asyncDispose]();
  });

  it('does not add new hosts after global abort', async () => {
    const { factory, calls } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => [makeHost('a')],
      okSigner,
      async () => null,
      factory,
    );

    controller.abort();
    await manager.reconcile();

    expect(calls).toHaveLength(0);
    expect(manager.hostNames()).toEqual([]);
  });

  it('skips plain-http agent URLs unless insecure plaintext collection is allowed', async () => {
    const originalConsoleWarn = console.warn;
    const warns: string[] = [];
    console.warn = mock((msg?: unknown) => warns.push(String(msg)));
    try {
      const { factory, calls } = makeFactory();
      // makeHost defaults to http:// URLs: the pre-TLS-provisioning shape.
      let url = 'http://a:9090';
      const manager = new HostCollectorManager(
        makeWorkerConfig({ agents: { allowInsecurePlaintext: false } }),
        controller.signal,
        () => Promise.resolve([makeHost('a', { agentUrl: url })]),
        okSigner,
        () => Promise.resolve(null),
        factory,
      );

      await manager.reconcile();
      expect(calls).toHaveLength(0);
      expect(manager.hostNames()).toEqual([]);
      expect(warns.some((w) => w.includes("skipping host 'a'") && w.includes('plain http://'))).toBe(true);

      // Reconciling again does not repeat the warning.
      await manager.reconcile();
      expect(calls).toHaveLength(0);
      expect(warns.filter((w) => w.includes("skipping host 'a'"))).toHaveLength(1);

      // Once TLS provisioning flips the URL to https, collectors start.
      url = 'https://a:9090';
      await manager.reconcile();
      expect(calls).toHaveLength(1);
      expect(manager.hostNames()).toEqual(['a']);
    } finally {
      console.warn = originalConsoleWarn;
    }
  });

  it('skips pending hosts with an empty agent URL until the URL is provisioned', async () => {
    const originalConsoleWarn = console.warn;
    const warns: string[] = [];
    console.warn = mock((msg?: unknown) => warns.push(String(msg)));
    try {
      const { factory, calls } = makeFactory();
      let url = '';
      const manager = new HostCollectorManager(
        makeWorkerConfig({ agents: { allowInsecurePlaintext: false } }),
        controller.signal,
        () => Promise.resolve([makeHost('a', { agentUrl: url })]),
        okSigner,
        () => Promise.resolve(null),
        factory,
      );

      await manager.reconcile();
      expect(calls).toHaveLength(0);
      expect(manager.hostNames()).toEqual([]);
      expect(warns.some((w) => w.includes("skipping host 'a'") && w.includes('agent URL is empty'))).toBe(true);

      // Reconciling again does not repeat the warning.
      await manager.reconcile();
      expect(calls).toHaveLength(0);
      expect(warns.filter((w) => w.includes("skipping host 'a'"))).toHaveLength(1);

      // Once TLS provisioning sets the URL, the host becomes eligible again.
      url = 'https://a:9090';
      await manager.reconcile();
      expect(calls).toHaveLength(1);
      expect(manager.hostNames()).toEqual(['a']);
    } finally {
      console.warn = originalConsoleWarn;
    }
  });

  it('collects over plain http when WORKER_ALLOW_INSECURE_AGENTS-style config allows it', async () => {
    const { factory, calls } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig({ agents: { allowInsecurePlaintext: true } }),
      controller.signal,
      () => Promise.resolve([makeHost('a')]),
      okSigner,
      () => Promise.resolve(null),
      factory,
    );

    await manager.reconcile();
    expect(calls).toHaveLength(1);
    expect(manager.hostNames()).toEqual(['a']);
  });

  it('asyncDispose stops collectors for all tracked hosts', async () => {
    const { factory, created } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => [makeHost('a'), makeHost('b'), makeHost('c')],
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(manager.hostNames()).toHaveLength(3);

    await manager[Symbol.asyncDispose]();

    expect(manager.hostNames()).toEqual([]);
    for (const c of created) expect(c.stopped).toBe(true);
  });

  it('runners() returns promises for all active runners', async () => {
    const { factory } = makeFactory();
    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => [makeHost('a'), makeHost('b')],
      async (n) => async () => `jwt-${n}`,
      async () => null,
      factory,
    );

    await manager.reconcile();
    const runners = manager.runners();
    expect(runners).toHaveLength(2);
    expect(runners.every((r) => r instanceof Promise)).toBe(true);

    await manager[Symbol.asyncDispose]();
  });

  it('logs error when a runner rejects', async () => {
    let rejectFn!: (err: Error) => void;
    const factory: HostCollectorFactory = (host, _signer, controller, stack) => {
      const runner = new Promise<void>((_, rej) => { rejectFn = rej; });
      const collector = {
        name: `fake-${host.name}`,
        stopped: false,
        run: () => runner,
        stop: function () {},
        [Symbol.asyncDispose]: async function () {},
      } as unknown as BaseCollector;
      stack.use(collector);
      controller.signal.addEventListener('abort', () => rejectFn(new Error('aborted')), { once: true });
      return { collectors: [collector], runners: [runner] };
    };

    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => [makeHost('a')],
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    rejectFn(new Error('stream died'));
    await waitForCondition(() => (console.error as ReturnType<typeof mock>).mock.calls.length > 0);
    expect(console.error).toHaveBeenCalled();

    await manager[Symbol.asyncDispose]();
  });

  it('detaches per-host abort listeners from globalSignal on remove', async () => {
    const { factory } = makeFactory();
    let hosts = [makeHost('a'), makeHost('b'), makeHost('c')];

    // Spy on add/removeEventListener to count net listener attachments.
    let attached = 0;
    let detached = 0;
    const realAdd = controller.signal.addEventListener.bind(controller.signal);
    const realRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((type: string, listener: any, opts?: any) => {
      if (type === 'abort') attached++;
      return realAdd(type, listener, opts);
    }) as any;
    controller.signal.removeEventListener = ((type: string, listener: any) => {
      if (type === 'abort') detached++;
      return realRemove(type, listener);
    }) as any;

    const manager = new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      async () => hosts,
      okSigner,
      async () => null,
      factory,
    );

    await manager.reconcile();
    expect(attached).toBe(3);

    // Drop b and c — each remove should detach its abort listener.
    hosts = [makeHost('a')];
    await manager.reconcile();

    expect(detached).toBe(2);
    expect(manager.hostNames()).toEqual(['a']);

    await manager[Symbol.asyncDispose]();
    // 'a' detaches on dispose
    expect(detached).toBe(3);
  });

  it('reads and writes the container inventory with a time limit', async () => {
    const statements: string[] = [];
    const pool = fakePool((sql) => {
      statements.push(sql);
      return Promise.resolve({ rows: [{ event_type: 'upsert' }], rowCount: 1 });
    });
    const stopped = new AbortController();
    stopped.abort();
    await using stack = new AsyncDisposableStack();
    const factory = defaultHostCollectorFactory({ getPool: () => pool } as unknown as DatabaseClient, makeWorkerConfig());
    const { collectors } = factory(makeHost('a'), () => Promise.resolve('token'), stopped, stack, null);
    const inventory = collectors.find((collector) => collector instanceof ContainerInventoryCollector);
    if (!inventory) throw new Error('no inventory collector');

    await inventory['metadataRepository']?.upsertEntityMetadata('a/1', 'name', 'web');
    await inventory['eventRepository'].insert({} as NewContainerEvent);
    await inventory['eventRepository'].getCurrentSnapshot();

    expect(statements.filter((sql) => sql.startsWith('BEGIN'))).toEqual([
      'BEGIN; SET LOCAL statement_timeout = 4500',
      'BEGIN; SET LOCAL statement_timeout = 4500',
      'BEGIN; SET LOCAL statement_timeout = 59500',
    ]);
  });
});

describe('HostCollectorManager: the key of a host', () => {
  const STATS = '/stats/stream';
  const INVENTORY = '/containers/events';
  let controller: AbortController;
  let timers: TimerMock;
  let fetchSpy: Mock<typeof fetch>;
  let errorSpy: Mock<typeof console.error>;
  let infoSpy: Mock<typeof console.info>;
  let logSpy: Mock<typeof console.log>;

  beforeEach(() => {
    controller = new AbortController();
    timers = mockSetTimeout({ fireImmediately: true });
    fetchSpy = spyOn(globalThis, 'fetch');
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    controller.abort();
    timers.restore();
    for (const spy of [fetchSpy, errorSpy, infoSpy, logSpy]) spy.mockRestore();
  });

  function answerWith(answer: (request: { host: string; path: string; token: string; signal: AbortSignal }) => Promise<Response>): void {
    fetchSpy.mockImplementation(((url: string, init: RequestInit) => {
      const { hostname, pathname } = new URL(url);
      const token = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
      return answer({ host: hostname, path: pathname, token, signal: init.signal! });
    }) as typeof fetch);
  }

  function openStream(signal: AbortSignal): Response {
    return new Response(new ReadableStream({
      start: (stream) => signal.addEventListener('abort', () => stream.error(signal.reason), { once: true }),
    }));
  }

  function managerFor(hosts: string[], readKey: (hostName: string) => Promise<CryptoKey | null>): HostCollectorManager {
    const pool = fakePool(() => Promise.resolve({ rows: [], rowCount: 0 }));
    return new HostCollectorManager(
      makeWorkerConfig(),
      controller.signal,
      () => Promise.resolve(hosts.map((name) => makeHost(name))),
      hostSigner({ getPrivateKeyForHost: readKey }),
      () => Promise.resolve(null),
      defaultHostCollectorFactory({ getPool: () => pool } as unknown as DatabaseClient, makeWorkerConfig()),
    );
  }

  it('signs the next connection of both collectors with the new key after a rotation', async () => {
    const oldKey = await generateKeyPair('EdDSA');
    const newKey = await generateKeyPair('EdDSA');
    let stored = oldKey.privateKey;
    const keysSeen: Record<string, string[]> = { [STATS]: [], [INVENTORY]: [] };
    const rotated = Promise.withResolvers<undefined>();
    const reconnected = Promise.withResolvers<undefined>();
    answerWith(async ({ path, token }) => {
      const signedWithOld = await jwtVerify(token, oldKey.publicKey).then(() => true, () => false);
      keysSeen[path].push(signedWithOld ? 'old' : 'new');
      const attempts = Object.values(keysSeen).map((seen) => seen.length);
      if (Math.min(...attempts) === 1) {
        stored = newKey.privateKey;
        rotated.resolve(undefined);
      }
      await rotated.promise;
      if (Math.min(...attempts) >= 2) reconnected.resolve(undefined);
      return new Response(null, { status: 401 });
    });
    await using manager = managerFor(['a'], () => Promise.resolve(stored));

    await manager.reconcile();
    await reconnected.promise;

    expect(keysSeen[STATS].slice(0, 2)).toEqual(['old', 'new']);
    expect(keysSeen[INVENTORY].slice(0, 2)).toEqual(['old', 'new']);
  });

  for (const { reason, read, logged } of [
    {
      reason: 'the database is away',
      read: () => Promise.reject(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })),
      logged: () => 2,
    },
    { reason: 'the host has no key', read: () => Promise.resolve(null), logged: (tries: number) => tries },
  ]) {
    it(`keeps trying a host while ${reason}, and leaves the other hosts alone`, async () => {
      const { privateKey } = await generateKeyPair('EdDSA');
      let failedReads = 0;
      const connections: string[] = [];
      const connected = Promise.withResolvers<undefined>();
      answerWith(({ host, path, signal }) => {
        connections.push(host + path);
        if (connections.length === 4) connected.resolve(undefined);
        return Promise.resolve(openStream(signal));
      });
      await using manager = managerFor(['a', 'b'], (name) => {
        if (name === 'b' || failedReads === 6) return Promise.resolve(privateKey);
        failedReads++;
        return read();
      });

      await manager.reconcile();
      await connected.promise;

      expect(connections.sort()).toEqual(['a', 'b'].flatMap((host) => [host + INVENTORY, host + STATS]));
      expect(errorSpy).toHaveBeenCalledTimes(logged(failedReads));
    });
  }
});
