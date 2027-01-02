import { describe, it, expect, mock, beforeEach, afterEach, beforeAll, spyOn } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { PoolClient } from 'pg';
import { mockModule } from '@/lib/test/mock-module';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';
import type { AuthUser } from '@/lib/auth/types';
import { parseUserSettingsNotifyPayload } from '@/lib/database/repositories/settings-repository';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { connectPooledListener, type ListenerConnection, type ListenerHandlers } from '@/lib/database/pg-listener';

const mockAuthenticate = mock(async () => ({ id: 'test-user' } as unknown));
const mockFindByName = mock(async (_: string) => null as null | { name: string; agentUrl: string });
const mockGetPrivateKeyForHost = mock(async (_: string) => null as null | object);

// Real server-init runs deploy recovery and DB shutdown hooks on import. Stub it to a no-op.
mock.module('@/lib/server-init', () => ({}));

class FakePoolClient extends EventEmitter {
  queries: string[] = [];
  released = false;
  async query(sql: string): Promise<unknown> {
    this.queries.push(sql);
    return {};
  }
  release(): void {
    this.released = true;
  }
}

function makePoolHarness() {
  const clients: FakePoolClient[] = [];
  return {
    clients,
    connect(handlers: ListenerHandlers): Promise<ListenerConnection> {
      const client = new FakePoolClient();
      clients.push(client);
      return connectPooledListener({ connect: () => Promise.resolve(client as unknown as PoolClient) }, handlers);
    },
  };
}

const settingsHarness = makePoolHarness();
const userSettingsHarness = makePoolHarness();
const stackHarness = makePoolHarness();
const settingsState = { all: new Map<string, string>(), values: new Map<string, string>() };
const userSettingsState = new Map<number, Map<string, string>>();
const stackState = { snapshot: [] as DockerInventorySnapshotContainer[] };

mockModule<typeof import('@/lib/settings/settings-broadcast-service')>(
  '@/lib/settings/settings-broadcast-service',
  (real) => ({
    ...real,
    settingsBroadcastService: new real.SettingsBroadcastService({
      connect: settingsHarness.connect,
      loadAllSettings: async () => new Map(settingsState.all),
      loadSingleSetting: async (key) => settingsState.values.get(key) ?? null,
    }),
    userSettingsBroadcastService: new real.SettingsBroadcastService<number>({
      connect: userSettingsHarness.connect,
      channel: 'user_settings_change',
      parseNotification: parseUserSettingsNotifyPayload,
      loadAllSettings: (userId) => Promise.resolve(new Map(userSettingsState.get(userId))),
      loadSingleSetting: (key, userId) => Promise.resolve(userSettingsState.get(userId)?.get(key) ?? null),
    }),
  }),
);

mockModule<typeof import('@/lib/stacks/stack-status-broadcast-service')>(
  '@/lib/stacks/stack-status-broadcast-service',
  (real) => ({
    ...real,
    stackStatusBroadcastService: new real.StackStatusBroadcastService({
      connect: stackHarness.connect,
      loadSnapshot: async () => stackState.snapshot,
    }),
  }),
);

mockModule<typeof import('@/lib/auth/ws-auth')>('@/lib/auth/ws-auth', (real) => ({
  ...real,
  authenticateWsUpgrade: async () => {
    const user = await mockAuthenticate();
    return user ? { user, session: null } : null;
  },
}));

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({
  ...real,
  databaseConnectionManager: {
    getClient: async () => ({ getPool: () => ({} as object) }),
  },
}));

mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({
  ...real,
  loadDatabaseConfig: () => ({}),
}));

mockModule<typeof import('@/lib/database/repositories/host-repository')>('@/lib/database/repositories/host-repository', (real) => ({
  ...real,
  HostRepository: class {
    findByName = mockFindByName;
  },
}));

mockModule<typeof import('@/lib/database/repositories/agent-keypairs-repository')>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({
  ...real,
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = mockGetPrivateKeyForHost;
  },
}));

const mockGetCertForHost = mock(async (_: string) => null as null | string);
mockModule<typeof import('@/lib/database/repositories/agent-tls-certificates-repository')>(
  '@/lib/database/repositories/agent-tls-certificates-repository',
  (real) => ({
    ...real,
    AgentTlsCertificatesRepository: class {
      getCertForHost = mockGetCertForHost;
    },
  }),
);

const mockLoadMasterKeyring = mock(() => Promise.resolve({}));
mockModule<typeof import('@/lib/crypto/master-key')>('@/lib/crypto/master-key', (real) => ({
  ...real,
  loadMasterKeyring: mockLoadMasterKeyring,
}));

const mockSignAgentJwt = mock(() => Promise.resolve('fake.jwt.token'));
mockModule<typeof import('@/lib/crypto/agent-jwt')>('@/lib/crypto/agent-jwt', (real) => ({
  ...real,
  signAgentJwt: mockSignAgentJwt,
}));

// Real server-init runs deploy recovery and DB shutdown hooks on import. Stub it to a no-op.
mock.module('@/lib/server-init', () => ({}));

type StatsSubscribeCall = { source: string; onRows: (rows: unknown[]) => void; onError: () => void };
const statsSubscribeCalls: StatsSubscribeCall[] = [];
const statsSubscribeWaiters: ((call: StatsSubscribeCall) => void)[] = [];
const mockStatsUnsubscribe = mock(() => {});

function nextStatsSubscribe(): Promise<StatsSubscribeCall> {
  return new Promise((resolve) => statsSubscribeWaiters.push(resolve));
}

mockModule<typeof import('@/lib/database/subscription-service')>('@/lib/database/subscription-service', (real) => ({
  ...real,
  statsPollService: {
    subscribe: (source: string, onRows: (rows: unknown[]) => void, onError?: () => void) => {
      const call: StatsSubscribeCall = { source, onRows, onError: onError ?? (() => {}) };
      statsSubscribeCalls.push(call);
      statsSubscribeWaiters.shift()?.(call);
      return mockStatsUnsubscribe;
    },
    stop: async () => {},
  },
}));

import {
  LOGS_DEGRADED_MESSAGE,
  LOGS_UNREADABLE_MESSAGE,
  MAX_PENDING_FRAMES,
  PREFIX_TOPIC_ADAPTERS,
  STATIC_TOPIC_ADAPTERS,
  createMuxWsHandlers,
  defaultTopicAdapter,
  parseAgentSseBlock,
  subscribeUntilAborted,
} from '../mux';
import { RECONNECT_MAX_BACKOFF_MS } from '@/lib/mux/keepalive';
import { MAX_SESSION_TOPICS, MAX_SUB_BATCH, isValidTopic, type MuxFrameBody } from '@/lib/mux/protocol';
import type { Peer } from 'crossws';
import { mockSetTimeout, mockSetInterval, type TimerMock } from '@/lib/test/mock-timers';

interface FakePeer {
  id: string;
  request: Request;
  bufferedAmount: number;
  sent: { type: string; ref?: number; ok?: boolean; error?: string; code?: string; topic?: string; kind?: string; payload?: unknown; count?: number }[];
  sentRaw: string[];
  closeCalls: { code?: number; reason?: string }[];
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
}

function makePeer(id: string): FakePeer {
  const peer: FakePeer = {
    id,
    request: new Request('http://localhost:3000/api/mux'),
    bufferedAmount: 0,
    sent: [],
    sentRaw: [],
    closeCalls: [],
    send: (data: string) => { peer.sentRaw.push(data); peer.sent.push(JSON.parse(data)); },
    close: (code?: number, reason?: string) => { peer.closeCalls.push({ code, reason }); },
  };
  return peer;
}

function command(type: 'sub' | 'unsub', topics: string[], ref = 0): { text: () => string } {
  return { text: () => JSON.stringify({ type, ref, topics }) };
}

type AdapterCall = { topic: string; emit: (frame: MuxFrameBody) => void; signal: AbortSignal };

function makeAdapter() {
  const calls: AdapterCall[] = [];
  const adapter = mock((topic: string, emit: AdapterCall['emit'], signal: AbortSignal) => {
    calls.push({ topic, emit, signal });
  });
  return { calls, adapter };
}

const handlers = createMuxWsHandlers({ topicAdapter: () => {} });

describe('mux ws route', () => {
  let peerCounter = 0;

  beforeEach(() => {
    mockAuthenticate.mockClear();
    mockAuthenticate.mockImplementation(async () => ({ id: 'test-user' } as unknown));
  });

  afterEach(() => {
    for (const fixture of openPeers) fixture.teardown();
    openPeers.length = 0;
  });

  const openPeers: { teardown: () => void }[] = [];

  async function openWith(deps: { adapter: (topic: string, emit: AdapterCall['emit'], signal: AbortSignal) => void | Promise<void> }): Promise<{ peer: FakePeer; h: ReturnType<typeof createMuxWsHandlers> }> {
    const h = createMuxWsHandlers({ topicAdapter: deps.adapter });
    const peer = makePeer(`peer-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    openPeers.push({ teardown: () => h.close(peer as unknown as Peer) });
    return { peer, h };
  }

  it('closes the peer when auth fails', async () => {
    mockAuthenticate.mockImplementation(async () => null);
    const peer = makePeer(`peer-${++peerCounter}`);
    await handlers.open(peer as unknown as Peer);
    expect(peer.closeCalls[0]?.code).toBe(1008);
  });

  function authGate(): { gate: Promise<unknown>; release: (user: unknown) => void } {
    let release: (user: unknown) => void = () => {};
    const gate = new Promise<unknown>((resolve) => { release = resolve; });
    return { gate, release };
  }

  it('replays messages that arrive before open() finishes auth, in order', async () => {
    const { gate, release } = authGate();
    mockAuthenticate.mockImplementation(async () => gate);
    const { calls, adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer(`race-${++peerCounter}`);
    openPeers.push({ teardown: () => h.close(peer as unknown as Peer) });
    const opened = h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    await h.message(peer as unknown as Peer, command('unsub', ['inventory'], 2));

    expect(calls).toHaveLength(0);
    expect(peer.sent).toEqual([]);

    release({ id: 'test-user' } as unknown);
    await opened;

    expect(calls.map((c) => c.topic)).toEqual(['inventory']);
    expect(calls[0].signal.aborted).toBe(true);
    expect(peer.sent).toEqual([
      { type: 'ack', ref: 1, ok: true },
      { type: 'ack', ref: 2, ok: true },
    ]);
  });

  it('discards buffered messages unexecuted when auth then fails', async () => {
    const { gate, release } = authGate();
    mockAuthenticate.mockImplementation(async () => gate);
    const { calls, adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer(`race-${++peerCounter}`);
    const opened = h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));

    expect(calls).toHaveLength(0);

    release(null);
    await opened;

    expect(calls).toHaveLength(0);
    expect(peer.sent).toEqual([]);
    expect(peer.closeCalls[0]?.code).toBe(1008);
  });

  it('caps the pre-auth buffer instead of holding unbounded unauthenticated frames', async () => {
    const { gate, release } = authGate();
    mockAuthenticate.mockImplementation(async () => gate);
    const { adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer(`race-${++peerCounter}`);
    openPeers.push({ teardown: () => h.close(peer as unknown as Peer) });
    const opened = h.open(peer as unknown as Peer);
    for (let ref = 1; ref <= MAX_PENDING_FRAMES + 10; ref++) {
      await h.message(peer as unknown as Peer, command('sub', ['inventory'], ref));
    }

    release({ id: 'test-user' } as unknown);
    await opened;

    const acks = peer.sent.filter((f) => f.type === 'ack');
    expect(acks).toHaveLength(MAX_PENDING_FRAMES);
    expect(acks.every((a) => a.ok === true)).toBe(true);
  });

  it('leaves no session or ping timer when the socket closes while open() is authenticating', async () => {
    const { gate, release } = authGate();
    mockAuthenticate.mockImplementation(() => gate);
    const { calls, adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer(`race-${++peerCounter}`);
    const intervals = mockSetInterval();
    try {
      const opened = h.open(peer as unknown as Peer);
      h.close(peer as unknown as Peer);
      release({ id: 'test-user' });
      await opened;

      expect(intervals.scheduled).toHaveLength(0);
      await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
      expect(calls).toHaveLength(0);
      expect(peer.sent).toEqual([]);
    } finally {
      intervals.restore();
      h.close(peer as unknown as Peer);
    }
  });

  it('leaves no ping timer running wherever a close lands during open()', async () => {
    const h = createMuxWsHandlers({ topicAdapter: () => undefined });
    const intervals = mockSetInterval();
    try {
      let microtasksBeforeClose = 0;
      for (let openedFirst = false; !openedFirst; microtasksBeforeClose++) {
        const peer = makePeer(`race-${++peerCounter}`);
        const scheduledBefore = intervals.scheduled.length;
        const opened = h.open(peer as unknown as Peer);
        for (let i = 0; i < microtasksBeforeClose; i++) await Promise.resolve();
        openedFirst = intervals.scheduled.length > scheduledBefore;
        h.close(peer as unknown as Peer);
        await opened;

        expect(intervals.scheduled.filter((timer) => !timer.cleared)).toEqual([]);
      }
      expect(microtasksBeforeClose).toBeGreaterThan(1);
    } finally {
      intervals.restore();
    }
  });

  it('sends no frame of any kind for a topic once it is unsubscribed', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    await h.message(peer as unknown as Peer, command('unsub', ['inventory'], 2));

    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'init', containers: [] } });
    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'upsert' } });
    calls[0].emit({ topic: 'inventory', kind: 'error', payload: { message: 'Unknown host: server1', gone: true } });

    expect(peer.sent.filter((f) => f.type === 'event')).toEqual([]);
  });

  it('sends no frame of any kind for a topic once its socket closes', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    h.close(peer as unknown as Peer);

    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'init', containers: [] } });
    calls[0].emit({ topic: 'inventory', kind: 'error', payload: { message: 'Unknown host: server1', gone: true } });

    expect(peer.sent.filter((f) => f.type === 'event')).toEqual([]);
  });

  it('starts the adapter for each subscribed topic and acks the command', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });

    await h.message(peer as unknown as Peer, command('sub', ['inventory', 'logs:s/abc']));

    expect(calls.map((c) => c.topic)).toEqual(['inventory', 'logs:s/abc']);
    expect(peer.sent).toEqual([{ type: 'ack', ref: 0, ok: true }]);
  });

  it('accepts the image-updates control topic', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });

    await h.message(peer as unknown as Peer, command('sub', ['image-updates']));

    expect(calls.map((c) => c.topic)).toEqual(['image-updates']);
    expect(peer.sent).toEqual([{ type: 'ack', ref: 0, ok: true }]);
  });

  it('accepts every statically handled topic as a valid command topic', () => {
    for (const topic of Object.keys(STATIC_TOPIC_ADAPTERS)) {
      expect(isValidTopic(topic)).toBe(true);
    }
  });

  it('forwards adapter frames to the peer as event frames', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory']));

    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'init', containers: [] } });

    expect(peer.sent[1]).toEqual({
      type: 'event',
      topic: 'inventory',
      kind: 'data',
      payload: { type: 'init', containers: [] },
    });
  });

  it('re-subscribing an active topic restarts its adapter (resync)', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 2));

    expect(calls).toHaveLength(2);
    expect(calls[0].signal.aborted).toBe(true);
    expect(calls[1].signal.aborted).toBe(false);
  });

  it('unsubscribing aborts the topic adapter', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    await h.message(peer as unknown as Peer, command('unsub', ['inventory'], 2));

    expect(calls[0].signal.aborted).toBe(true);
    expect(peer.sent.at(-1)).toEqual({ type: 'ack', ref: 2, ok: true });
  });

  it('reports a gone error frame when the topic adapter fails to start', async () => {
    const { peer, h } = await openWith({ adapter: () => Promise.reject(new Error('adapter boom')) });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));

    const events = peer.sent.filter((f) => f.type === 'event');
    expect(events.map((f) => f.kind)).toEqual(['error', 'stream_end']);
    expect((events[0].payload as { message?: string }).message).toBe('Stream failed to start');
  });

  it('aborts the topic when the peer send fails mid-stream', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));

    peer.send = () => { throw new Error('socket gone'); };
    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'init', containers: [] } });

    expect(calls[0].signal.aborted).toBe(true);
  });

  it('accepts subscribes up to the 250-topic session circuit breaker', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    let ref = 0;
    for (let i = 0; i < MAX_SESSION_TOPICS; i += MAX_SUB_BATCH) {
      const batch = Array.from(
        { length: Math.min(MAX_SUB_BATCH, MAX_SESSION_TOPICS - i) },
        (_, j) => `logs:s/c${i + j}`,
      );
      await h.message(peer as unknown as Peer, command('sub', batch, ++ref));
    }

    expect(calls).toHaveLength(250);
    expect(peer.sent).toHaveLength(9);
    expect(peer.sent.every((f) => f.ok === true)).toBe(true);
  });

  it('rejects the 251st subscribe with a topic_limit error ack', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    let ref = 0;
    for (let i = 0; i < MAX_SESSION_TOPICS; i += MAX_SUB_BATCH) {
      const batch = Array.from(
        { length: Math.min(MAX_SUB_BATCH, MAX_SESSION_TOPICS - i) },
        (_, j) => `logs:s/c${i + j}`,
      );
      await h.message(peer as unknown as Peer, command('sub', batch, ++ref));
    }
    peer.sent.length = 0;

    await h.message(peer as unknown as Peer, command('sub', ['logs:s/extra'], ++ref));

    expect(peer.sent).toEqual([{
      type: 'ack',
      ref,
      ok: false,
      error: 'Session topic limit (250) reached. Unsubscribe unused topics',
      code: 'topic_limit',
    }]);
    expect(calls).toHaveLength(250);
  });

  it('keeps the session alive after a limit rejection and frees slots on unsubscribe', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    let ref = 0;
    for (let i = 0; i < MAX_SESSION_TOPICS; i += MAX_SUB_BATCH) {
      const batch = Array.from(
        { length: Math.min(MAX_SUB_BATCH, MAX_SESSION_TOPICS - i) },
        (_, j) => `logs:s/c${i + j}`,
      );
      await h.message(peer as unknown as Peer, command('sub', batch, ++ref));
    }
    await h.message(peer as unknown as Peer, command('sub', ['logs:s/extra'], ++ref));
    expect(peer.sent.at(-1)?.code).toBe('topic_limit');
    expect(peer.closeCalls).toHaveLength(0);
    expect(calls[1].signal.aborted).toBe(false);

    await h.message(peer as unknown as Peer, command('unsub', ['logs:s/c0'], ++ref));
    expect(peer.sent.at(-1)).toEqual({ type: 'ack', ref, ok: true });

    await h.message(peer as unknown as Peer, command('sub', ['logs:s/c0'], ++ref));
    expect(peer.sent.at(-1)).toEqual({ type: 'ack', ref, ok: true });
    expect(calls.at(-1)?.topic).toBe('logs:s/c0');
    expect(peer.closeCalls).toHaveLength(0);
  });

  it('rejects malformed commands', async () => {
    const { peer, h } = await openWith({ adapter: () => {} });
    await h.message(peer as unknown as Peer, { text: () => 'not json' });
    expect(peer.sent).toEqual([]);

    await h.message(peer as unknown as Peer, { text: () => JSON.stringify({ type: 'nope' }) });
    expect(peer.sent.at(-1)).toEqual({ type: 'ack', ref: 0, ok: false, error: 'Invalid command' });
  });

  it('tears every topic down when the peer closes', async () => {
    const { calls, adapter } = makeAdapter();
    const { peer, h } = await openWith({ adapter });
    await h.message(peer as unknown as Peer, command('sub', ['inventory', 'logs:s/abc']));
    h.close(peer as unknown as Peer);

    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 9));
    expect(calls).toHaveLength(2);
  });

  describe('bulk drop policy under a synthetic slow consumer', () => {
    let timeouts: TimerMock;
    let intervals: TimerMock;

    beforeEach(() => {
      timeouts = mockSetTimeout();
      intervals = mockSetInterval();
    });

    afterEach(() => {
      intervals.restore();
      timeouts.restore();
    });

    it('sheds bulk stats frames and reports per-topic counts on the tick', async () => {
      const { calls, adapter } = makeAdapter();
      const { peer, h } = await openWith({ adapter });
      peer.bufferedAmount = 2 * 1024 * 1024;
      await h.message(peer as unknown as Peer, command('sub', ['stats:docker', 'stats:zfs'], 1));
      expect(peer.sent).toEqual([{ type: 'ack', ref: 1, ok: true }]);

      for (let i = 1; i <= 3; i++) {
        calls[0].emit({ topic: 'stats:docker', kind: 'data', payload: [{ time: i }] });
      }
      calls[1].emit({ topic: 'stats:zfs', kind: 'data', payload: [{ time: 1 }] });
      expect(peer.sent).toHaveLength(1);

      timeouts.fireNext();

      expect(peer.sentRaw).toContain('{"type":"event","topic":"stats:docker","kind":"dropped","count":3}');
      expect(peer.sentRaw).toContain('{"type":"event","topic":"stats:zfs","kind":"dropped","count":1}');
      h.close(peer as unknown as Peer);
    });

    it('coalesces control frames to latest and keeps heartbeats flowing under pressure', async () => {
      const { calls, adapter } = makeAdapter();
      const { peer, h } = await openWith({ adapter });
      peer.bufferedAmount = 2 * 1024 * 1024;
      await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));

      calls[0].emit({ topic: 'inventory', kind: 'data', payload: { rev: 1 } });
      calls[0].emit({ topic: 'inventory', kind: 'data', payload: { rev: 2 } });
      calls[0].emit({ topic: 'inventory', kind: 'data', payload: { rev: 3 } });

      intervals.fireNext();
      expect(peer.sentRaw).toContain('{"type":"ping"}');

      timeouts.fireNext();
      const events = peer.sent.filter((f) => f.type === 'event');
      expect(events).toEqual([{ type: 'event', topic: 'inventory', kind: 'data', payload: { rev: 3 } }]);
      h.close(peer as unknown as Peer);
    });

    it('flushes pending reports before resuming delivery once pressure clears', async () => {
      const { calls, adapter } = makeAdapter();
      const { peer, h } = await openWith({ adapter });
      peer.bufferedAmount = 2 * 1024 * 1024;
      await h.message(peer as unknown as Peer, command('sub', ['stats:docker', 'inventory'], 1));

      calls[0].emit({ topic: 'stats:docker', kind: 'data', payload: [{ time: 1 }] });
      calls[1].emit({ topic: 'inventory', kind: 'data', payload: { rev: 1 } });
      peer.bufferedAmount = 0;
      calls[0].emit({ topic: 'stats:docker', kind: 'data', payload: [{ time: 2 }] });

      const dropIdx = peer.sentRaw.indexOf('{"type":"event","topic":"stats:docker","kind":"dropped","count":1}');
      const invIdx = peer.sentRaw.indexOf('{"type":"event","topic":"inventory","kind":"data","payload":{"rev":1}}');
      const dataIdx = peer.sentRaw.indexOf('{"type":"event","topic":"stats:docker","kind":"data","payload":[{"time":2}]}');
      expect(dropIdx).toBeGreaterThanOrEqual(0);
      expect(invIdx).toBeGreaterThan(dropIdx);
      expect(dataIdx).toBeGreaterThan(invIdx);
      h.close(peer as unknown as Peer);
    });
  });
});

describe('parseAgentSseBlock', () => {
  it('parses plain data frames as message events', () => {
    expect(parseAgentSseBlock('data: {"text":"hi"}')).toEqual({ event: 'message', data: '{"text":"hi"}' });
  });

  it('parses named events and joins multi-line data', () => {
    expect(parseAgentSseBlock('event: error\ndata: {"message":\ndata: "gone"}')).toEqual({
      event: 'error',
      data: '{"message":\n"gone"}',
    });
  });

  it('ignores comment lines', () => {
    expect(parseAgentSseBlock(': keepalive\ndata: 1')).toEqual({ event: 'message', data: '1' });
  });
});

describe('logs adapter pipe', () => {
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;

  function sseBody(text: string): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    });
  }

  beforeEach(() => {
    mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent' }));
    mockGetPrivateKeyForHost.mockImplementation(async () => ({ kty: 'OKP' } as object));
    mockGetCertForHost.mockImplementation(async () => 'FAKE-PEM');
  });

  afterEach(() => {
    (globalThis as unknown as Record<string, unknown>).fetch = origFetch;
    (globalThis as unknown as Record<string, unknown>).setTimeout = origSetTimeout;
    mockFindByName.mockImplementation(async () => null);
    mockGetPrivateKeyForHost.mockImplementation(async () => null);
    mockGetCertForHost.mockImplementation(async () => null);
  });

  const GONE_FRAME = 'event: error\ndata: {"error":"Container not found","gone":true}\n\n';

  function captureTimers(): { delays: number[]; fire: () => Promise<void> } {
    let pending: (() => void)[] = [];
    const delays: number[] = [];
    spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      pending.push(fn);
      delays.push(ms ?? 0);
      return pending.length;
    }) as unknown as typeof setTimeout);
    return {
      delays,
      fire: async () => {
        const queue = pending;
        pending = [];
        for (const fn of queue) fn();
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
  }

  function fetchBodies(...bodies: string[]) {
    const fetchMock = mock(async () => new Response(sseBody(bodies.shift() ?? GONE_FRAME)));
    (globalThis as unknown as Record<string, unknown>).fetch = fetchMock;
    return fetchMock;
  }

  async function subscribeToLogs(peerId: string) {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(peerId);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['logs:server1/abc'], 1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    return {
      events: () => peer.sent.filter((f) => f.type === 'event'),
      close: () => h.close(peer as unknown as Peer),
    };
  }

  it('re-emits agent frames as mux frames and stops when the container is gone', async () => {
    const timers = captureTimers();
    const fetchMock = fetchBodies(
      'data: {"text":"hi","stream":"stdout"}\n\n' +
      'event: backlog_done\ndata: {}\n\n' +
      GONE_FRAME,
    );

    const logs = await subscribeToLogs('pipe-peer');

    expect(logs.events().map((e) => e.kind)).toEqual(['backlog_start', 'data', 'backlog_done', 'error', 'stream_end']);
    expect(logs.events()[1].payload).toEqual({ text: 'hi', stream: 'stdout' });
    expect(logs.events()[3].payload).toEqual({ message: 'Container not found', gone: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(timers.delays).toEqual([]);
    logs.close();
  });

  it('pins the line a viewer sees while the agent cannot read the logs from Docker', () => {
    expect(LOGS_UNREADABLE_MESSAGE).toBe('The agent could not read these logs from Docker, retrying in the background');
  });

  it('treats an error frame off the contract as logs the agent could not read, and logs the frame', async () => {
    const timers = captureTimers();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      fetchBodies('event: error\ndata: {"message":"not the contract"}\n\n');

      const logs = await subscribeToLogs('pipe-peer-off-contract');

      expect(logs.events().at(-1)?.payload).toEqual({ message: LOGS_UNREADABLE_MESSAGE, gone: false });
      expect(String(logged.mock.calls[0][0])).toContain('{"message":"not the contract"}');
      expect(timers.delays).toEqual([1000]);
      logs.close();
    } finally {
      logged.mockRestore();
    }
  });

  it('does not reconnect to an older agent that ends its stream when the container stops', async () => {
    const timers = captureTimers();
    const fetchMock = fetchBodies(
      'data: {"text":"bye","stream":"stdout"}\n\n' +
      'event: backlog_done\ndata: {}\n\n' +
      'event: stream_end\ndata: {}\n\n',
    );

    const logs = await subscribeToLogs('pipe-peer-old-agent');

    expect(logs.events().map((e) => e.kind)).toEqual(['backlog_start', 'data', 'backlog_done', 'stream_end']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(timers.delays).toEqual([]);
    logs.close();
  });

  const unreadable = (error: string) => `: ok\n\nevent: error\ndata: {"error":"${error}"}\n\n`;
  const backlogOf = (text: string) => `: ok\n\ndata: {"text":"${text}","stream":"stdout"}\n\nevent: backlog_done\ndata: {}\n\n`;

  it('keeps the shown lines and shows one line for an outage until the logs can be read again', async () => {
    const timers = captureTimers();
    fetchBodies(
      backlogOf('before'),
      unreadable('docker down'),
      unreadable('docker down'),
      unreadable('still starting'),
      backlogOf('after'),
    );

    const logs = await subscribeToLogs('pipe-peer-keep-lines');
    for (let i = 0; i < 4; i++) await timers.fire();

    expect(logs.events().map(({ kind, payload }) => ({ kind, payload }))).toEqual([
      { kind: 'backlog_start', payload: {} },
      { kind: 'data', payload: { text: 'before', stream: 'stdout' } },
      { kind: 'backlog_done', payload: {} },
      { kind: 'error', payload: { message: LOGS_UNREADABLE_MESSAGE, gone: false } },
      { kind: 'backlog_start', payload: {} },
      { kind: 'data', payload: { text: 'after', stream: 'stdout' } },
      { kind: 'backlog_done', payload: {} },
    ]);
    logs.close();
  });

  it('skips a line in the wrong shape, logs each cause once, and goes on with the lines that follow', async () => {
    const timers = captureTimers();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bad = '"text"\n\ndata: 5\n\ndata: {}\n\ndata: {}\n\n';
      fetchBodies(`: ok\n\ndata: ${bad}data: {"text":"good","stream":"stdout"}\n\n`, ': ok\n\ndata: {}\n\n');

      const logs = await subscribeToLogs('pipe-peer-bad-lines');
      await timers.fire();

      expect(logs.events().filter((e) => e.kind === 'data').map((e) => e.payload)).toEqual([{ text: 'good', stream: 'stdout' }]);
      const skipped = logged.mock.calls.filter(([line]) => String(line).includes('skipped a log line'));
      expect(skipped).toHaveLength(3);
      expect(skipped[2]).toEqual([expect.stringContaining('stream: '), { host: 'server1', containerId: 'abc' }]);
      logs.close();
    } finally {
      logged.mockRestore();
    }
  });

  it('clears the shown lines for a backlog with no lines', async () => {
    const timers = captureTimers();
    fetchBodies(backlogOf('before'), ': ok\n\nevent: backlog_done\ndata: {}\n\n');

    const logs = await subscribeToLogs('pipe-peer-empty-backlog');
    await timers.fire();

    expect(logs.events().map((e) => e.kind)).toEqual(['backlog_start', 'data', 'backlog_done', 'backlog_start', 'backlog_done']);
    logs.close();
  });

  it('reports the same failure again once lines were shown in between', async () => {
    const timers = captureTimers();
    fetchBodies(unreadable('aborted'), backlogOf('back'), unreadable('refused'), unreadable('aborted'));

    const logs = await subscribeToLogs('pipe-peer-second-outage');
    for (let i = 0; i < 3; i++) await timers.fire();

    expect(logs.events().map((e) => e.kind)).toEqual(['error', 'backlog_start', 'data', 'backlog_done', 'error']);
    logs.close();
  });

  it('logs each error the agent sends once with its container, and never sends it to the viewer', async () => {
    const timers = captureTimers();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      fetchBodies(unreadable('aborted'), unreadable('refused'), unreadable('aborted'), unreadable('refused'));

      const logs = await subscribeToLogs('pipe-peer-alternating');
      for (let i = 0; i < 3; i++) await timers.fire();

      const container = { host: 'server1', containerId: 'abc' };
      expect(logged.mock.calls).toEqual([
        ['[mux-ws] log upstream degraded: the agent answered: aborted', container],
        ['[mux-ws] log upstream degraded: the agent answered: refused', container],
      ]);
      expect(logs.events().map((e) => e.payload)).toEqual([{ message: LOGS_UNREADABLE_MESSAGE, gone: false }]);
      logs.close();
    } finally {
      logged.mockRestore();
    }
  });

  it('ends the view with the outage that is true now when the two kinds follow each other', async () => {
    const timers = captureTimers();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refused = () => Promise.reject(new Error('refused\nforged log line'));
      const dockerDown = () => Promise.resolve(new Response(sseBody(unreadable('aborted\\nforged log line'))));
      const answers = [refused, refused, dockerDown, dockerDown, refused];
      (globalThis as unknown as Record<string, unknown>).fetch = mock(() => answers.shift()?.());

      const logs = await subscribeToLogs('pipe-peer-mixed-outages');
      for (let i = 0; i < 4; i++) await timers.fire();

      expect(logs.events().map((e) => (e.payload as { message: string }).message)).toEqual([
        LOGS_DEGRADED_MESSAGE,
        LOGS_UNREADABLE_MESSAGE,
        LOGS_DEGRADED_MESSAGE,
      ]);
      expect(logged.mock.calls.map(([line]) => String(line))).toEqual([
        '[mux-ws] log upstream degraded: refused forged log line',
        '[mux-ws] log upstream degraded: the agent answered: aborted forged log line',
      ]);
      logs.close();
    } finally {
      logged.mockRestore();
    }
  });

  it('signs a new token for every connection, since one expires while a view stays open', async () => {
    const timers = captureTimers();
    for (const token of ['first', 'second']) mockSignAgentJwt.mockImplementationOnce(() => Promise.resolve(token));
    const authorization: (string | null)[] = [];
    (globalThis as unknown as Record<string, unknown>).fetch = mock((_url: string, init?: RequestInit) => {
      authorization.push(new Headers(init?.headers).get('Authorization'));
      return Promise.resolve(new Response(sseBody(backlogOf('line'))));
    });

    const logs = await subscribeToLogs('pipe-peer-token');
    await timers.fire();

    expect(authorization).toEqual(['Bearer first', 'Bearer second']);
    logs.close();
  });

  it('keeps the shown lines and retries when signing the token for a reconnect fails', async () => {
    const timers = captureTimers();
    mockSignAgentJwt
      .mockImplementationOnce(() => Promise.resolve('first'))
      .mockImplementationOnce(() => Promise.reject(new Error('signing failed')));
    const fetchMock = fetchBodies(backlogOf('before'), backlogOf('after'));

    const logs = await subscribeToLogs('pipe-peer-signing-fails');
    await timers.fire();

    expect(logs.events().map((e) => e.kind)).toEqual(['backlog_start', 'data', 'backlog_done', 'error']);
    expect(logs.events()[3].payload).toMatchObject({ gone: false });

    await timers.fire();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logs.events().at(-2)?.payload).toEqual({ text: 'after', stream: 'stdout' });
    logs.close();
  });

  it('logs each cause of an outage once, and shows the viewer one line', async () => {
    const timers = captureTimers();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const answers = [
        () => Promise.reject(new Error('refused')),
        () => Promise.reject(new Error('refused')),
        () => Promise.resolve(new Response(null, { status: 401 })),
        () => Promise.resolve(new Response(null, { status: 401 })),
        () => Promise.resolve(new Response(sseBody(backlogOf('back')))),
        () => Promise.reject(new Error('refused')),
      ];
      (globalThis as unknown as Record<string, unknown>).fetch = mock(() => answers.shift()?.());

      const logs = await subscribeToLogs('pipe-peer-causes');
      for (let i = 0; i < 5; i++) await timers.fire();

      expect(logged.mock.calls.map(([line]) => String(line))).toEqual([
        '[mux-ws] log upstream degraded: refused',
        '[mux-ws] log upstream degraded: Agent request failed with status 401',
        '[mux-ws] log upstream degraded: refused',
      ]);
      expect(logs.events().map((e) => e.kind)).toEqual(['error', 'backlog_start', 'data', 'backlog_done', 'error']);
      logs.close();
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ['closes', (stream: ReadableStreamDefaultController<Uint8Array>) => stream.close()],
    ['is cut', (stream: ReadableStreamDefaultController<Uint8Array>) => stream.error(new Error('socket reset'))],
    ['ends in an error', (stream: ReadableStreamDefaultController<Uint8Array>) => {
      stream.enqueue(new TextEncoder().encode(unreadable('follow failed')));
      stream.close();
    }],
  ])('starts the backoff over only after a stream that lasted, when it %s', async (_, end) => {
    const timers = captureTimers();
    let now = 0;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const liveFor = [0, RECONNECT_MAX_BACKOFF_MS, RECONNECT_MAX_BACKOFF_MS + 1, 0];
      const liveStream = (liveMs: number) => {
        let backlogSent = false;
        // With no read-ahead, the second pull comes only after the adapter handled the backlog.
        return new ReadableStream<Uint8Array>({
          pull(stream) {
            if (!backlogSent) {
              backlogSent = true;
              stream.enqueue(new TextEncoder().encode(backlogOf('line')));
              return;
            }
            now += liveMs;
            end(stream);
          },
        }, { highWaterMark: 0 });
      };
      (globalThis as unknown as Record<string, unknown>).fetch = mock(() => Promise.resolve(new Response(liveStream(liveFor.shift() ?? 0))));

      const logs = await subscribeToLogs('pipe-peer-backoff');
      for (let i = 0; i < 3; i++) await timers.fire();

      expect(timers.delays).toEqual([1000, 2000, 1000, 2000]);
      logs.close();
    } finally {
      clock.mockRestore();
    }
  });

  it('ends without another request when the topic is aborted while it waits to reconnect', async () => {
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    try {
      const fetchMock = fetchBodies(backlogOf('line'));
      const emitted: MuxFrameBody[] = [];
      const controller = new AbortController();
      const user: AuthUser = { id: 1, email: 'alice@example.com', name: 'Alice', role: 'viewer' };
      const isReconnectWait = ([, ms]: unknown[]) => ms === 1000;

      const running = defaultTopicAdapter('logs:server1/abc', (frame) => emitted.push(frame), controller.signal, user);
      await waitForCondition(() => setTimeoutSpy.mock.calls.some(isReconnectWait));
      const wait = setTimeoutSpy.mock.results[setTimeoutSpy.mock.calls.findIndex(isReconnectWait)].value;
      const emittedAtAbort = emitted.length;
      controller.abort();
      await running;

      expect(clearTimeoutSpy.mock.calls.some(([timer]) => timer === wait)).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(emitted).toHaveLength(emittedAtAbort);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('retries the agent fetch with capped backoff, reports degradation once, and recovers', async () => {
    const timers = captureTimers();
    let attempts = 0;
    (globalThis as unknown as Record<string, unknown>).fetch = mock(async () => {
      attempts++;
      if (attempts <= 2) throw new Error('agent down');
      return new Response(sseBody('data: {"text":"back","stream":"stdout"}\n\n' + GONE_FRAME));
    }) as unknown as typeof fetch;

    const logs = await subscribeToLogs('pipe-peer-2');
    for (let i = 0; i < 2; i++) await timers.fire();

    expect(timers.delays).toEqual([1000, 2000]);
    expect(logs.events().filter((e) => e.kind === 'backlog_start')).toHaveLength(1);
    expect(logs.events().filter((e) => e.kind === 'data')).toHaveLength(1);
    const errors = logs.events().filter((e) => e.kind === 'error');
    expect(errors).toHaveLength(2);
    expect((errors[0].payload as { gone?: boolean }).gone).toBe(false);
    expect((errors[0].payload as { message?: string }).message).toContain('retrying');
    logs.close();
  });

  it.each([
    ['a reachable host', (): void => undefined],
    ['an unknown host', (): void => { mockFindByName.mockImplementation(() => Promise.resolve(null)); }],
    ['a host with no keypair', (): void => { mockGetPrivateKeyForHost.mockImplementation(() => Promise.resolve(null)); }],
    ['an https host with no pinned certificate', (): void => {
      mockFindByName.mockImplementation(() => Promise.resolve({ name: 'server1', agentUrl: 'https://agent' }));
      mockGetCertForHost.mockImplementation(() => Promise.resolve(null));
    }],
  ] as const)('does no further work and sends nothing for %s once the logs topic is aborted', async (_, arrange) => {
    arrange();
    const user: AuthUser = { id: 1, email: 'alice@example.com', name: 'Alice', role: 'viewer' };
    const fetchMock = mock((_url: string, init?: RequestInit) => Promise.resolve().then(() => {
      if (init?.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      return new Response(sseBody(GONE_FRAME));
    }));
    (globalThis as unknown as Record<string, unknown>).fetch = fetchMock;
    const steps = [mockFindByName, mockLoadMasterKeyring, mockGetPrivateKeyForHost, mockGetCertForHost, mockSignAgentJwt, fetchMock];
    const stepCalls = () => steps.map((step) => step.mock.calls.length);

    let microtasksBeforeAbort = 0;
    for (let finishedFirst = false; !finishedFirst; microtasksBeforeAbort++) {
      for (const step of steps) step.mockClear();
      const emitted: MuxFrameBody[] = [];
      const progress = { settled: false };
      const controller = new AbortController();
      const started = Promise.resolve(
        defaultTopicAdapter('logs:server1/abc', (frame) => emitted.push(frame), controller.signal, user),
      ).then(() => { progress.settled = true; });
      for (let i = 0; i < microtasksBeforeAbort; i++) await Promise.resolve();
      finishedFirst = progress.settled;
      const callsAtAbort = stepCalls();
      const emittedAtAbort = emitted.length;
      controller.abort();
      await started;

      expect(stepCalls()).toEqual(callsAtAbort);
      expect(emitted).toHaveLength(emittedAtAbort);
    }
    expect(microtasksBeforeAbort).toBeGreaterThan(1);
  });

  it('emits a gone error for permanent failures', async () => {
    mockFindByName.mockImplementation(async () => null);
    (globalThis as unknown as Record<string, unknown>).fetch = mock(async () => {
      throw new Error('should not fetch');
    }) as unknown as typeof fetch;

    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('pipe-peer-3');
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['logs:server1/abc'], 1));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const events = peer.sent.filter((f) => f.type === 'event');
    expect(events.map((e) => e.kind)).toEqual(['error', 'stream_end']);
    expect((events[0].payload as { gone?: boolean }).gone).toBe(true);
    expect((events[0].payload as { message?: string }).message).toContain('Unknown host');
    h.close(peer as unknown as Peer);
  });

  it('emits a gone error when an https agent URL has no pinned TLS certificate', async () => {
    mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'https://agent' }));
    mockGetCertForHost.mockImplementation(async () => null);
    (globalThis as unknown as Record<string, unknown>).fetch = mock(async () => {
      throw new Error('should not fetch');
    }) as unknown as typeof fetch;

    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('pipe-peer-4');
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['logs:server1/abc'], 1));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const events = peer.sent.filter((f) => f.type === 'event');
    expect(events.map((e) => e.kind)).toEqual(['error', 'stream_end']);
    expect((events[0].payload as { gone?: boolean }).gone).toBe(true);
    expect((events[0].payload as { message?: string }).message).toBe(
      'No pinned TLS certificate for host: server1. See the agent TLS recovery steps in the self-hosting guide.',
    );
    h.close(peer as unknown as Peer);
  });

  it('emits a gone error when the stored certificate is whitespace only', async () => {
    mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'https://agent' }));
    mockGetCertForHost.mockImplementation(async () => '   ');
    (globalThis as unknown as Record<string, unknown>).fetch = mock(async () => {
      throw new Error('should not fetch');
    }) as unknown as typeof fetch;

    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('pipe-peer-5');
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['logs:server1/abc'], 1));
    await new Promise<void>((resolve) => setImmediate(resolve));

    const events = peer.sent.filter((f) => f.type === 'event');
    expect(events.map((e) => e.kind)).toEqual(['error', 'stream_end']);
    expect((events[0].payload as { gone?: boolean }).gone).toBe(true);
    h.close(peer as unknown as Peer);
  });
});

type SentFrame = FakePeer['sent'][number];

function dataFrames(peer: FakePeer, topic: string): SentFrame[] {
  return peer.sent.filter((f) => f.type === 'event' && f.topic === topic && f.kind === 'data');
}

describe('control topics (settings, stack-status)', () => {
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  async function until(predicate: () => boolean, maxRounds = 50): Promise<void> {
    for (let i = 0; i < maxRounds && !predicate(); i++) await settle();
  }

  beforeAll(async () => {
    // Pre-warm the adapters' dynamic import chain so init delivery is pure microtasks per test.
    await import('@/lib/server-init');
    await import('@/lib/settings/settings-broadcast-service');
    await import('@/lib/stacks/stack-status-broadcast-service');
    await import('@/lib/channels/stack-status');
  });
  const expectedStackEntry = {
    host: 'server1',
    stack: 'plex',
    containers: [
      {
        id: 'c1',
        name: 'plex',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'plex',
        ports: [],
        mounts: [],
      },
    ],
    updated_at: '2026-03-21T00:00:00.000Z',
  };
  let peerCounter = 0;

  beforeEach(() => {
    mockAuthenticate.mockImplementation(async () => ({ id: 'test-user' } as unknown));
    settingsHarness.clients.length = 0;
    stackHarness.clients.length = 0;
    settingsState.all = new Map([['theme', 'dark']]);
    settingsState.values = new Map([['theme', 'light']]);
    stackState.snapshot = [
      {
        host: 'server1',
        containerId: 'c1',
        name: 'plex',
        image: 'plexinc/pms-docker',
        imageDigest: null,
        state: 'running',
        composeProject: 'plex',
        serviceKey: 'plex/plex',
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        updatedAt: new Date('2026-03-21T00:00:00Z'),
        labels: {},
        ports: [],
        mounts: [],
      },
    ];
  });

  it('delivers initial state for settings and stack-status on one connection', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(`ctl-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['settings', 'stack-status'], 1));
    await until(() => dataFrames(peer, 'settings').length >= 1 && dataFrames(peer, 'stack-status').length >= 2);

    expect(dataFrames(peer, 'settings')).toHaveLength(1);
    expect(dataFrames(peer, 'settings')[0].payload).toEqual({ type: 'init', settings: { theme: 'dark' } });
    expect(dataFrames(peer, 'stack-status').map((f) => f.payload)).toEqual([[expectedStackEntry], { type: 'deploys_missed' }]);
    expect(peer.sent.filter((f) => f.type === 'ack')).toEqual([{ type: 'ack', ref: 1, ok: true }]);
    h.close(peer as unknown as Peer);
  });

  it('forwards live settings changes and stack deploy updates as data frames', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(`ctl-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['settings', 'stack-status'], 1));
    await until(() => dataFrames(peer, 'settings').length >= 1 && dataFrames(peer, 'stack-status').length >= 2);

    settingsHarness.clients.at(-1)?.emit('notification', { channel: 'settings_change', payload: 'theme' });
    await until(() => dataFrames(peer, 'settings').length >= 2);
    expect(dataFrames(peer, 'settings')[1].payload).toEqual({ type: 'change', key: 'theme', value: 'light' });

    const outcome = { deployId: 7, status: 'succeeded', action: 'deploy', trigger: 'ui' };
    stackHarness.clients.at(-1)?.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({ stack: 'plex', host: 'server1', outcome }),
    });
    await until(() => dataFrames(peer, 'stack-status').length >= 3);
    expect(dataFrames(peer, 'stack-status')[2].payload).toEqual({
      type: 'deploy_changed',
      stack: 'plex',
      host: 'server1',
      outcome,
    });
    h.close(peer as unknown as Peer);
  });

  it('stops delivery on unsub and re-delivers current state on re-subscribe', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(`ctl-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['settings', 'stack-status'], 1));
    await until(() => dataFrames(peer, 'settings').length >= 1 && dataFrames(peer, 'stack-status').length >= 2);

    await h.message(peer as unknown as Peer, command('unsub', ['settings', 'stack-status'], 2));
    await settle();
    const afterUnsub = peer.sent.length;
    settingsHarness.clients.at(-1)?.emit('notification', { channel: 'settings_change', payload: 'theme' });
    stackHarness.clients.at(-1)?.emit('notification', {
      channel: 'deploy_change',
      payload: JSON.stringify({ stack: 'plex', host: 'server1' }),
    });
    await settle();
    await settle();
    expect(peer.sent.length).toBe(afterUnsub);
    expect(dataFrames(peer, 'settings')).toHaveLength(1);
    expect(dataFrames(peer, 'stack-status')).toHaveLength(2);

    await h.message(peer as unknown as Peer, command('sub', ['settings', 'stack-status'], 3));
    await until(() => dataFrames(peer, 'settings').length >= 2 && dataFrames(peer, 'stack-status').length >= 4);
    expect(dataFrames(peer, 'settings')[1].payload).toEqual({ type: 'init', settings: { theme: 'dark' } });
    expect(dataFrames(peer, 'stack-status').slice(2).map((f) => f.payload)).toEqual([[expectedStackEntry], { type: 'deploys_missed' }]);
  });
});

describe('user-settings topic', () => {
  let peerCounter = 0;
  const alice: AuthUser = { id: 1, email: 'alice@example.com', name: 'Alice', role: 'viewer' };
  const bob: AuthUser = { id: 2, email: 'bob@example.com', name: 'Bob', role: 'admin' };

  beforeAll(async () => {
    await import('@/lib/settings/settings-broadcast-service');
  });

  beforeEach(() => {
    userSettingsHarness.clients.length = 0;
    userSettingsState.clear();
    userSettingsState.set(alice.id, new Map([['general/use12HourTime', 'false']]));
    userSettingsState.set(bob.id, new Map([['general/use12HourTime', 'true']]));
  });

  async function openAs(user: AuthUser): Promise<{ peer: FakePeer; h: ReturnType<typeof createMuxWsHandlers> }> {
    mockAuthenticate.mockImplementation(() => Promise.resolve(user));
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(`user-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['user-settings'], 1));
    await waitForCondition(() => dataFrames(peer, 'user-settings').length >= 1);
    return { peer, h };
  }

  it("sends each session its own user's values, taken from the authenticated session", async () => {
    const a = await openAs(alice);
    const b = await openAs(bob);

    expect(dataFrames(a.peer, 'user-settings')[0].payload).toEqual({ type: 'init', settings: { 'general/use12HourTime': 'false' } });
    expect(dataFrames(b.peer, 'user-settings')[0].payload).toEqual({ type: 'init', settings: { 'general/use12HourTime': 'true' } });
    a.h.close(a.peer as unknown as Peer);
    b.h.close(b.peer as unknown as Peer);
  });

  it("delivers a change to every open client of that user and to no other user's client", async () => {
    const a1 = await openAs(alice);
    const a2 = await openAs(alice);
    const b = await openAs(bob);

    userSettingsState.get(alice.id)?.set('docker/chartWindowSeconds', '600');
    userSettingsHarness.clients.at(-1)?.emit('notification', {
      channel: 'user_settings_change',
      payload: `${alice.id}:docker/chartWindowSeconds`,
    });
    await waitForCondition(() => dataFrames(a1.peer, 'user-settings').length >= 2 && dataFrames(a2.peer, 'user-settings').length >= 2);

    const change = { type: 'change', key: 'docker/chartWindowSeconds', value: '600' };
    expect(dataFrames(a1.peer, 'user-settings')[1].payload).toEqual(change);
    expect(dataFrames(a2.peer, 'user-settings')[1].payload).toEqual(change);
    expect(dataFrames(b.peer, 'user-settings')).toHaveLength(1);
    for (const { h, peer } of [a1, a2, b]) h.close(peer as unknown as Peer);
  });

  it('rejects a topic that names a user', async () => {
    mockAuthenticate.mockImplementation(() => Promise.resolve(alice));
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer(`user-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', [`user-settings:${bob.id}`], 4));

    expect(peer.sent.filter((f) => f.type === 'ack')).toEqual([{ type: 'ack', ref: 0, ok: false, error: 'Invalid command' }]);
    expect(userSettingsHarness.clients).toHaveLength(0);
    h.close(peer as unknown as Peer);
  });

  it.each([
    ['user-settings', () => userSettingsHarness.clients],
    ['settings', () => settingsHarness.clients],
  ] as const)('leaves no %s subscription and sends nothing when unsubscribed before it starts', async (topic, listenerClients) => {
    settingsHarness.clients.length = 0;
    const emitted: MuxFrameBody[] = [];
    const controller = new AbortController();
    const started = defaultTopicAdapter(topic, (frame) => emitted.push(frame), controller.signal, alice);
    controller.abort();
    await started;

    expect(listenerClients()).toHaveLength(0);
    expect(emitted).toEqual([]);
  });
});

describe('stats topic adapters', () => {
  beforeEach(() => {
    statsSubscribeCalls.length = 0;
    mockStatsUnsubscribe.mockClear();
  });

  it('subscribes each stats topic to its poll source and replays no history', async () => {
    for (const [topic, source] of [
      ['stats:docker', 'docker'],
      ['stats:zfs', 'zfs'],
      ['stats:proxmox', 'proxmox'],
    ] as const) {
      const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
      const peer = makePeer(`stats-${source}`);
      await h.open(peer as unknown as Peer);
      const subscribed = nextStatsSubscribe();
      await h.message(peer as unknown as Peer, command('sub', [topic], 1));
      const call = await subscribed;

      expect(call.source).toBe(source);
      expect(peer.sent).toEqual([{ type: 'ack', ref: 1, ok: true }]);
      h.close(peer as unknown as Peer);
    }
  });

  it('publishes poll deltas as data frames in the existing wire shape', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('stats-delta');
    await h.open(peer as unknown as Peer);
    const subscribed = nextStatsSubscribe();
    await h.message(peer as unknown as Peer, command('sub', ['stats:docker'], 1));
    const call = await subscribed;

    call.onRows([{ time: 1000, host: 'server1', cpu_percent: 1.5 }]);

    expect(peer.sentRaw).toContain(
      '{"type":"event","topic":"stats:docker","kind":"data","payload":[{"time":1000,"host":"server1","cpu_percent":1.5}]}',
    );
    h.close(peer as unknown as Peer);
  });

  it('surfaces poll failure as a recoverable error frame', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('stats-error');
    await h.open(peer as unknown as Peer);
    const subscribed = nextStatsSubscribe();
    await h.message(peer as unknown as Peer, command('sub', ['stats:zfs'], 1));
    const call = await subscribed;

    call.onError();

    expect(peer.sentRaw).toContain(
      '{"type":"event","topic":"stats:zfs","kind":"error","payload":{"message":"Stats polling failed, retrying","gone":false}}',
    );
    h.close(peer as unknown as Peer);
  });

  it('unsubscribing stops the poll subscription', async () => {
    const h = createMuxWsHandlers({ topicAdapter: defaultTopicAdapter });
    const peer = makePeer('stats-unsub');
    await h.open(peer as unknown as Peer);
    const subscribed = nextStatsSubscribe();
    await h.message(peer as unknown as Peer, command('sub', ['stats:proxmox'], 1));
    await subscribed;

    await h.message(peer as unknown as Peer, command('unsub', ['stats:proxmox'], 2));

    expect(mockStatsUnsubscribe).toHaveBeenCalledTimes(1);
    h.close(peer as unknown as Peer);
  });

  it('rejects an unregistered stats source with a gone error frame', async () => {
    const emitted: MuxFrameBody[] = [];
    const user = { id: 1, email: 'a@example.com', name: null, role: 'viewer' } as const;
    await defaultTopicAdapter('stats:bogus', (frame) => emitted.push(frame), new AbortController().signal, user);

    expect(emitted).toEqual([
      { topic: 'stats:bogus', kind: 'error', payload: { message: 'Invalid stats topic', gone: true } },
    ]);
    expect(statsSubscribeCalls).toHaveLength(0);
  });
});

describe('frame wire format', () => {
  it('serializes existing kinds byte-identically', async () => {
    const { calls, adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer('wire-existing');
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['inventory'], 1));
    calls[0].emit({ topic: 'inventory', kind: 'data', payload: { type: 'init', containers: [] } });
    calls[0].emit({ topic: 'inventory', kind: 'backlog_start', payload: {} });
    calls[0].emit({ topic: 'inventory', kind: 'backlog_done', payload: {} });
    calls[0].emit({ topic: 'inventory', kind: 'error', payload: { message: 'x', gone: true } });

    expect(peer.sentRaw.slice(1)).toEqual([
      '{"type":"event","topic":"inventory","kind":"data","payload":{"type":"init","containers":[]}}',
      '{"type":"event","topic":"inventory","kind":"backlog_start","payload":{}}',
      '{"type":"event","topic":"inventory","kind":"backlog_done","payload":{}}',
      '{"type":"event","topic":"inventory","kind":"error","payload":{"message":"x","gone":true}}',
    ]);
    h.close(peer as unknown as Peer);
  });

  it('serializes dropped frames as kind, topic, count', async () => {
    const { calls, adapter } = makeAdapter();
    const h = createMuxWsHandlers({ topicAdapter: adapter });
    const peer = makePeer('wire-dropped');
    await h.open(peer as unknown as Peer);
    await h.message(peer as unknown as Peer, command('sub', ['stats:docker'], 1));
    calls[0].emit({ topic: 'stats:docker', kind: 'dropped', count: 3 });

    expect(peer.sentRaw[1]).toBe('{"type":"event","topic":"stats:docker","kind":"dropped","count":3}');

    h.close(peer as unknown as Peer);
  });
});

describe('topic adapters and an abort before they subscribe', () => {
  type TrackedService = { subscribe: (...args: unknown[]) => () => void };
  const liveCallbacks = new Set<(event: unknown) => void>();
  const restoreSpies: (() => void)[] = [];
  const services = new Map<string, TrackedService>();
  const user: AuthUser = { id: 1, email: 'alice@example.com', name: 'Alice', role: 'viewer' };
  let peerCounter = 0;

  const subscribingServices: [topic: string, load: () => Promise<unknown>][] = [
    ['inventory', async () => (await import('@/lib/docker/docker-inventory-broadcast-service')).dockerInventoryBroadcastService],
    ['agent-inventory', async () => (await import('@/lib/agents/agent-inventory-broadcast-service')).agentInventoryBroadcastService],
    ['settings', async () => (await import('@/lib/settings/settings-broadcast-service')).settingsBroadcastService],
    ['user-settings', async () => (await import('@/lib/settings/settings-broadcast-service')).userSettingsBroadcastService],
    ['stack-status', async () => (await import('@/lib/stacks/stack-status-broadcast-service')).stackStatusBroadcastService],
    ['image-updates', async () => (await import('@/lib/stacks/image-update-broadcast-service')).imageUpdateBroadcastService],
    ['proxmox-state', async () => (await import('@/lib/proxmox/proxmox-state-broadcast-service')).proxmoxStateBroadcastService],
    ['stats:docker', async () => (await import('@/lib/database/subscription-service')).statsPollService],
  ];
  const subscribingTopics = subscribingServices.map(([topic]) => topic);
  const prefixesWithOwnAbortTest = ['logs:'];
  const maxMicrotasksBeforeSubscribe = 200;

  beforeAll(async () => {
    for (const [topic, load] of subscribingServices) services.set(topic, (await load()) as TrackedService);
  });

  beforeEach(() => {
    liveCallbacks.clear();
    for (const service of services.values()) {
      const spy = spyOn(service, 'subscribe').mockImplementation((...args: unknown[]) => {
        const callback = args.find((arg) => typeof arg === 'function') as (event: unknown) => void;
        liveCallbacks.add(callback);
        return () => {
          liveCallbacks.delete(callback);
        };
      });
      restoreSpies.push(() => spy.mockRestore());
    }
  });

  afterEach(() => {
    for (const restore of restoreSpies.splice(0)) restore();
  });

  async function openTracked(): Promise<{ peer: FakePeer; h: ReturnType<typeof createMuxWsHandlers>; started: Promise<void>[] }> {
    mockAuthenticate.mockImplementation(() => Promise.resolve(user));
    const started: Promise<void>[] = [];
    const h = createMuxWsHandlers({
      topicAdapter: (topic, emit, signal, sessionUser) => {
        const result = defaultTopicAdapter(topic, emit, signal, sessionUser);
        if (result) started.push(result);
        return result;
      },
    });
    const peer = makePeer(`abort-${++peerCounter}`);
    await h.open(peer as unknown as Peer);
    return { peer, h, started };
  }

  const eventFrames = (peer: FakePeer) => peer.sent.filter((f) => f.type === 'event');

  it('covers every registered topic adapter, or names the adapter that has its own abort test', () => {
    const uncoveredStatic = Object.keys(STATIC_TOPIC_ADAPTERS).filter((topic) => !subscribingTopics.includes(topic));
    const resolvedPrefixEntries = subscribingTopics
      .filter((topic) => !(topic in STATIC_TOPIC_ADAPTERS))
      .map((topic) => PREFIX_TOPIC_ADAPTERS.find(({ prefix }) => topic.startsWith(prefix)));
    const uncoveredPrefixes = PREFIX_TOPIC_ADAPTERS.filter(
      (entry) => !prefixesWithOwnAbortTest.includes(entry.prefix) && !resolvedPrefixEntries.includes(entry),
    ).map(({ prefix }) => prefix);

    expect([...uncoveredStatic, ...uncoveredPrefixes]).toEqual([]);
  });

  it.each(subscribingTopics)('leaves no %s subscription and sends no event when unsubscribed in the same tick as the sub', async (topic) => {
    const { peer, h, started } = await openTracked();
    await Promise.all([
      h.message(peer as unknown as Peer, command('sub', [topic], 1)),
      h.message(peer as unknown as Peer, command('unsub', [topic], 2)),
    ]);
    await Promise.all(started);

    expect(started).toHaveLength(1);
    expect(liveCallbacks.size).toBe(0);
    expect(eventFrames(peer)).toEqual([]);
    h.close(peer as unknown as Peer);
  });

  it.each(subscribingTopics)('leaves no %s subscription and sends no event when the socket closes right after the sub', async (topic) => {
    const { peer, h, started } = await openTracked();
    await h.message(peer as unknown as Peer, command('sub', [topic], 1));
    h.close(peer as unknown as Peer);
    await Promise.all(started);

    expect(started).toHaveLength(1);
    expect(liveCallbacks.size).toBe(0);
    expect(eventFrames(peer)).toEqual([]);
  });

  it.each(subscribingTopics)('leaves no %s subscription when the socket closes in the same tick as the sub', async (topic) => {
    const { peer, h, started } = await openTracked();
    const sub = h.message(peer as unknown as Peer, command('sub', [topic], 1));
    h.close(peer as unknown as Peer);
    await sub;
    await Promise.all(started);

    expect(liveCallbacks.size).toBe(0);
    expect(eventFrames(peer)).toEqual([]);
  });

  it.each(subscribingTopics)('leaves no %s subscription wherever an abort lands before the subscribe', async (topic) => {
    let microtasksBeforeAbort = 0;
    let subscribedFirst = false;
    for (; !subscribedFirst && microtasksBeforeAbort <= maxMicrotasksBeforeSubscribe; microtasksBeforeAbort++) {
      const controller = new AbortController();
      const started = defaultTopicAdapter(topic, () => undefined, controller.signal, user);
      for (let i = 0; i < microtasksBeforeAbort; i++) await Promise.resolve();
      subscribedFirst = liveCallbacks.size > 0;
      controller.abort();
      await started;

      expect(liveCallbacks.size).toBe(0);
    }
    if (!subscribedFirst) {
      throw new Error(`${topic} never subscribed to its spied service within ${maxMicrotasksBeforeSubscribe} microtasks`);
    }
    expect(microtasksBeforeAbort).toBeGreaterThan(1);
  });

  it.each([
    ['inventory', { type: 'init', containers: [] }, { type: 'init', containers: [] }],
    ['agent-inventory', { hosts: [] }, { hosts: [] }],
    ['proxmox-state', { connections: [] }, { connections: [] }],
    ['stack-status', { type: 'deploy_changed', stack: 'plex', host: 'server1' }, { type: 'deploy_changed', stack: 'plex', host: 'server1' }],
    [
      'image-updates',
      { type: 'updates_changed', stack: 'plex', host: 'server1', image: 'plexinc/pms-docker' },
      { type: 'updates_changed', stack: 'plex', host: 'server1', image: 'plexinc/pms-docker' },
    ],
    ['stats:docker', [{ time: 1000, host: 'server1' }], [{ time: 1000, host: 'server1' }]],
  ] as const)('forwards %s events as data frames until unsubscribed', async (topic, event, payload) => {
    const { peer, h, started } = await openTracked();
    await h.message(peer as unknown as Peer, command('sub', [topic], 1));
    await Promise.all(started);
    expect(liveCallbacks.size).toBe(1);

    for (const callback of liveCallbacks) callback(event);
    await waitForCondition(() => dataFrames(peer, topic).length === 1);
    expect(dataFrames(peer, topic)[0].payload).toEqual(payload);

    await h.message(peer as unknown as Peer, command('unsub', [topic], 2));
    expect(liveCallbacks.size).toBe(0);
    h.close(peer as unknown as Peer);
  });
});

describe('subscribeUntilAborted', () => {
  function makeService() {
    const unsubscribe = mock(() => undefined);
    const subscribe = mock<(callback: () => void, scope: number) => () => void>(() => unsubscribe);
    return { service: { subscribe }, subscribe, unsubscribe };
  }

  it('never subscribes when the signal is already aborted', () => {
    const { service, subscribe } = makeService();
    const controller = new AbortController();
    controller.abort();

    subscribeUntilAborted(controller.signal, service, () => undefined, 7);

    expect(subscribe).not.toHaveBeenCalled();
  });

  it('subscribes with the given arguments and keeps the subscription until the abort', () => {
    const { service, subscribe, unsubscribe } = makeService();
    const callback = () => undefined;

    subscribeUntilAborted(new AbortController().signal, service, callback, 7);

    expect(subscribe.mock.calls).toEqual([[callback, 7]]);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('unsubscribes once when the signal aborts after the subscribe', () => {
    const { service, unsubscribe } = makeService();
    const controller = new AbortController();
    subscribeUntilAborted(controller.signal, service, () => undefined, 7);

    controller.abort();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('does not unsubscribe again on a second abort event or a later abort call', () => {
    const { service, unsubscribe } = makeService();
    const controller = new AbortController();
    subscribeUntilAborted(controller.signal, service, () => undefined, 7);
    controller.abort();

    controller.signal.dispatchEvent(new Event('abort'));
    controller.abort();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
