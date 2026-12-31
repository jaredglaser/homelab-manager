import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { Peer } from 'crossws';
import type { AuthenticatedSession, SessionRef } from '@/lib/auth/types';
import { SessionWatch } from '@/lib/auth/session-watch';
import type { ActiveSession } from '@/lib/database/repositories/session-repository';
import type { MuxFrameBody } from '@/lib/mux/protocol';
import type * as SessionWatchModule from '@/lib/auth/session-watch';
import type * as WsAuthModule from '@/lib/auth/ws-auth';
import type * as DatabaseClientModule from '@/lib/clients/database-client';
import type * as DatabaseConfigModule from '@/lib/config/database-config';
import type * as HostRepositoryModule from '@/lib/database/repositories/host-repository';
import type * as AgentKeypairsRepositoryModule from '@/lib/database/repositories/agent-keypairs-repository';
import type * as AgentTlsCertificatesRepositoryModule from '@/lib/database/repositories/agent-tls-certificates-repository';
import type * as MasterKeyModule from '@/lib/crypto/master-key';
import type * as AgentJwtModule from '@/lib/crypto/agent-jwt';
import type * as AgentHttpModule from '@/lib/clients/agent-http';
import { fakeListenerConnection } from '@/lib/test/fake-listener-connection';
import { mockModule } from '@/lib/test/mock-module';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const active = new Map<string, ActiveSession>();
let listener = fakeListenerConnection();
const sessionWatch = new SessionWatch({
  connect: () => Promise.resolve(listener.connection),
  loadActive: () => Promise.resolve(new Map(active)),
});
mockModule<typeof SessionWatchModule>('@/lib/auth/session-watch', (real) => ({ ...real, sessionWatch }));

const authenticate = mock<() => Promise<AuthenticatedSession | null>>();
mockModule<typeof WsAuthModule>('@/lib/auth/ws-auth', (real) => ({ ...real, authenticateWsUpgrade: authenticate }));

const findHost = mock<() => Promise<{ name: string; agentUrl: string }>>();
mockModule<typeof DatabaseClientModule>('@/lib/clients/database-client', (real) => ({
  ...real,
  databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => ({}) }) },
}));
mockModule<typeof DatabaseConfigModule>('@/lib/config/database-config', () => ({ loadDatabaseConfig: () => ({}) }));
mockModule<typeof HostRepositoryModule>('@/lib/database/repositories/host-repository', (real) => ({
  ...real,
  HostRepository: class {
    findByName = findHost;
  },
}));
mockModule<typeof AgentKeypairsRepositoryModule>('@/lib/database/repositories/agent-keypairs-repository', () => ({
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = () => Promise.resolve({});
  },
}));
mockModule<typeof AgentTlsCertificatesRepositoryModule>(
  '@/lib/database/repositories/agent-tls-certificates-repository',
  () => ({
    AgentTlsCertificatesRepository: class {
      getCertForHost = () => Promise.resolve(null);
    },
  }),
);
mockModule<typeof MasterKeyModule>('@/lib/crypto/master-key', (real) => ({ ...real, loadMasterKeyring: () => Promise.resolve({}) }));
mockModule<typeof AgentJwtModule>('@/lib/crypto/agent-jwt', (real) => ({ ...real, signAgentJwt: () => Promise.resolve('jwt') }));

const agentSockets: { readyState: number; send: ReturnType<typeof mock>; close: ReturnType<typeof mock> }[] = [];
mockModule<typeof AgentHttpModule>('@/lib/clients/agent-http', (real) => ({
  ...real,
  openAgentWebSocket: () => {
    const socket = { readyState: WebSocket.OPEN, send: mock(), close: mock() };
    agentSockets.push(socket);
    return socket;
  },
}));

interface TerminalHooks {
  upgrade: (request: { url: string }) => Promise<{ context: { session: SessionRef | null } }>;
  open: (peer: Peer) => Promise<void>;
  message: (peer: Peer, message: { text: () => string }) => void;
  close: (peer: Peer) => void;
}

const { createMuxWsHandlers } = await import('../mux');
const terminalUrl = 'http://localhost:3000/api/docker-exec/abc?host=nas01';

let peerCount = 0;
function makePeer(context: { session?: SessionRef | null } = {}) {
  const close = mock<(code?: number, reason?: string) => void>();
  const peer = {
    id: `peer-${++peerCount}`, request: { url: terminalUrl }, context, bufferedAmount: 0, send: mock(), close,
  } as unknown as Peer;
  return { peer, close };
}

function signIn(id: string, role: ActiveSession['role'] = 'operator'): void {
  const remainingMs = 3_600_000;
  active.set(id, { remainingMs, role });
  authenticate.mockImplementation(() => Promise.resolve({
    user: { id: 1, email: 'user@example.com', name: null, role },
    session: { id, remainingMs },
  }));
}

function sessionsChanged(): void {
  listener.notify('session_change');
}

beforeEach(() => {
  active.clear();
  listener = fakeListenerConnection();
  agentSockets.length = 0;
  findHost.mockImplementation(() => Promise.resolve({ name: 'nas01', agentUrl: 'http://agent.lan:9090' }));
});

afterEach(() => {
  sessionWatch.stop();
});

describe('live data and logs of an ended session', () => {
  async function openMux() {
    const started: { topic: string; emit: (frame: MuxFrameBody) => void; signal: AbortSignal }[] = [];
    const handlers = createMuxWsHandlers({
      topicAdapter: (topic, emit, signal) => {
        started.push({ topic, emit, signal });
      },
    });
    const { peer, close } = makePeer();
    await handlers.open(peer);
    const subscribe = (topic: string) =>
      handlers.message(peer, { text: () => JSON.stringify({ type: 'sub', ref: 1, topics: [topic] }) });
    return { handlers, peer, close, started, subscribe };
  }

  it('stops every topic, closes as unauthorized and starts no new topic on the same connection', async () => {
    signIn('a');
    const { peer, close, started, subscribe } = await openMux();
    await subscribe('logs:nas01/abc');
    await subscribe('settings');
    const sent = (peer.send as ReturnType<typeof mock>).mock.calls.length;

    active.delete('a');
    sessionsChanged();
    await waitForCondition(() => close.mock.calls.length > 0);

    expect(close.mock.calls).toEqual([[1008, 'Unauthorized']]);
    expect(started.map(({ signal }) => signal.aborted)).toEqual([true, true]);
    started[0]?.emit({ topic: 'logs:nas01/abc', kind: 'data', payload: {} });
    await subscribe('inventory');
    expect(started).toHaveLength(2);
    expect(peer.send).toHaveBeenCalledTimes(sent);
  });

  it('stays open when another session ends or the role changes to viewer', async () => {
    signIn('b');
    const other = await openMux();
    signIn('a');
    const { close, started, subscribe } = await openMux();
    await subscribe('settings');

    active.set('a', { remainingMs: 3_600_000, role: 'viewer' });
    active.delete('b');
    sessionsChanged();
    await waitForCondition(() => other.close.mock.calls.length > 0);

    expect(close).not.toHaveBeenCalled();
    expect(started[0]?.signal.aborted).toBe(false);
  });

  it('no longer watches the session once the browser closed the connection', async () => {
    signIn('a');
    const { handlers, peer, close } = await openMux();
    handlers.close(peer);
    expect(listener.close).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('watches nothing when sign-in is turned off', async () => {
    authenticate.mockImplementation(() => Promise.resolve({
      user: { id: 0, email: 'admin@local', name: 'Admin', role: 'admin' },
      session: null,
    }));
    const { close } = await openMux();
    expect(listener.listened()).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });
});

describe('the terminal of an ended session', () => {
  let terminal: TerminalHooks;
  beforeAll(async () => {
    const route = (await import('../docker-exec/[containerId]')).default as unknown as (event: object) => { crossws: TerminalHooks };
    terminal = route({}).crossws;
  });

  async function upgradedPeer() {
    const { context } = await terminal.upgrade({ url: terminalUrl });
    return makePeer(context);
  }

  it('closes both ends and passes on nothing typed after that', async () => {
    signIn('a');
    const { peer, close } = await upgradedPeer();
    await terminal.open(peer);
    terminal.message(peer, { text: () => 'ls' });

    active.delete('a');
    sessionsChanged();
    await waitForCondition(() => close.mock.calls.length > 0);
    terminal.message(peer, { text: () => 'reboot' });

    expect(close.mock.calls).toEqual([[1000, 'Session ended']]);
    expect(agentSockets[0]?.close).toHaveBeenCalledTimes(1);
    expect(agentSockets[0]?.send.mock.calls).toEqual([['ls']]);
  });

  it('closes with a reason the user can read when their role is now viewer', async () => {
    signIn('a');
    const { peer, close } = await upgradedPeer();
    await terminal.open(peer);
    active.set('a', { remainingMs: 3_600_000, role: 'viewer' });
    sessionsChanged();
    await waitForCondition(() => close.mock.calls.length > 0);
    expect(close.mock.calls).toEqual([[1008, 'Your role was changed and no longer allows terminal use. Ask an admin if you need it.']]);
    expect(agentSockets[0]?.close).toHaveBeenCalledTimes(1);
  });

  it.each(['the session ends', 'the tab closes'])('connects to no agent when %s while the terminal opens', async (what) => {
    signIn('a');
    const { peer, close } = await upgradedPeer();
    const lookup = Promise.withResolvers<{ name: string; agentUrl: string }>();
    findHost.mockImplementation(() => lookup.promise);
    const opening = terminal.open(peer);
    await waitForCondition(() => findHost.mock.calls.length > 0 && listener.listened().length > 0);

    if (what === 'the tab closes') {
      terminal.close(peer);
    } else {
      active.delete('a');
      sessionsChanged();
      await waitForCondition(() => close.mock.calls.length > 0);
    }
    lookup.resolve({ name: 'nas01', agentUrl: 'http://agent.lan:9090' });
    await opening;

    expect(agentSockets).toHaveLength(0);
  });

  it('no longer watches the session once the agent closed the terminal', async () => {
    signIn('a');
    const { peer } = await upgradedPeer();
    await terminal.open(peer);
    (agentSockets[0] as unknown as WebSocket).onclose?.({ code: 1000, reason: '' } as CloseEvent);
    expect(listener.close).toHaveBeenCalledTimes(1);
  });
});
