import { describe, it, expect, mock, beforeEach, beforeAll, afterAll } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import type { AuthUser } from '@/lib/auth/types';

const mockFindByName = mock(async (_: string) => null as null | { name: string; agentUrl: string });
const mockGetPrivateKeyForHost = mock(async (_: string) => null as null | object);
const mockSignAgentJwt = mock(async () => 'fake.jwt.token');

let authResult: AuthUser | null = null;
const mockAuthenticateWsUpgrade = mock(async (): Promise<AuthUser | null> => authResult);

mockModule<typeof import('@/lib/auth/ws-auth')>('@/lib/auth/ws-auth', (real) => ({
  ...real,
  authenticateWsUpgrade: async () => {
    const user = await mockAuthenticateWsUpgrade();
    return user ? { user, session: null } : null;
  },
}));

function authUser(role: AuthUser['role']): AuthUser {
  return { id: 1, email: 'operator@example.com', name: 'Operator', role };
}

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({ ...real, 
  databaseConnectionManager: {
    getClient: async () => ({ getPool: () => ({} as object) }),
  },
}));

mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({ ...real, 
  loadDatabaseConfig: () => ({}),
}));

mockModule<typeof import('@/lib/database/repositories/host-repository')>('@/lib/database/repositories/host-repository', (real) => ({ ...real, 
  HostRepository: class {
    findByName = mockFindByName;
  },
}));

mockModule<typeof import('@/lib/database/repositories/agent-keypairs-repository')>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({ ...real,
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

mockModule<typeof import('@/lib/crypto/master-key')>('@/lib/crypto/master-key', (real) => ({ ...real, 
  loadMasterKeyring: async () => ({}),
}));

mockModule<typeof import('@/lib/crypto/agent-jwt')>('@/lib/crypto/agent-jwt', (real) => ({ ...real, 
  signAgentJwt: mockSignAgentJwt,
}));

// Indexed by construction order so tests can fire .onmessage, .onclose, .onerror.
interface ConstructedWs {
  url: string;
  init: unknown;
  binaryType: string;
  readyState: number;
  send: ReturnType<typeof mock>;
  close: ReturnType<typeof mock>;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  onerror: ((e: Event) => void) | null;
}
const constructedWebSockets: ConstructedWs[] = [];

const OriginalWebSocket = globalThis.WebSocket;
class MockWebSocket implements ConstructedWs {
  static OPEN = 1;
  static CLOSED = 3;
  binaryType = 'blob';
  readyState = MockWebSocket.OPEN;
  send = mock(() => {});
  close = mock(() => { this.readyState = MockWebSocket.CLOSED; });
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string, public init: unknown) {
    constructedWebSockets.push(this);
  }
}

beforeAll(() => {
  (globalThis as unknown as { WebSocket: typeof MockWebSocket }).WebSocket = MockWebSocket;
  console.error = mock(() => {});
});

afterAll(() => {
  (globalThis as unknown as { WebSocket: typeof OriginalWebSocket }).WebSocket = OriginalWebSocket;
});

const handlerModule = await import('../[containerId]');
// h3's defineWebSocketHandler wraps the hooks behind a request handler:
// when invoked it returns a 426 Response with `crossws` attached. To get the
// hook callbacks themselves, call the exported handler with any event-shaped
// argument and read `.crossws` off the resulting Response.
interface HandlerHooks {
  upgrade?: (req: { url: string }) => Promise<void>;
  open: (peer: FakePeer) => Promise<void>;
  message: (peer: FakePeer, msg: FakeMessage) => void;
  close: (peer: FakePeer) => void;
  error: (peer: FakePeer, err?: Error) => void;
}
const exported = handlerModule.default as unknown as (event: unknown) => Response & { crossws: HandlerHooks };
const handler: HandlerHooks = exported({} as unknown).crossws;

interface FakePeer {
  id: string;
  request: { url: string };
  context: { session: null };
  send: ReturnType<typeof mock>;
  close: ReturnType<typeof mock>;
}

interface FakeMessage {
  text: () => string;
  rawData?: ArrayBuffer | Buffer | null;
}

function makePeer(opts: { url: string; id?: string }): FakePeer {
  return {
    id: opts.id ?? 'peer-1',
    request: { url: opts.url },
    context: { session: null },
    send: mock(() => {}),
    close: mock(() => {}),
  };
}

beforeEach(() => {
  constructedWebSockets.length = 0;
  mockFindByName.mockReset();
  mockGetPrivateKeyForHost.mockReset();
  mockSignAgentJwt.mockClear();
  mockGetCertForHost.mockReset();
  mockFindByName.mockImplementation(async () => null);
  mockGetPrivateKeyForHost.mockImplementation(async () => null);
  mockSignAgentJwt.mockImplementation(async () => 'fake.jwt.token');
  mockGetCertForHost.mockImplementation(async () => 'FAKE-PEM');
  authResult = authUser('operator');
});

describe('docker-exec websocket route', () => {
  describe('upgrade', () => {
    async function upgradeAndCatch(url: string): Promise<unknown> {
      try {
        await handler.upgrade?.({ url });
      } catch (e) {
        return e;
      }
      return null;
    }

    it('rejects requests without host param with HTTP 400', async () => {
      const thrown = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123');
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(400);
    });

    it('passes when an operator session resolves and host param is present', async () => {
      const thrown = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=server1');
      expect(thrown).toBeNull();
    });

    it('rejects with HTTP 401 when no session resolves', async () => {
      authResult = null;
      const thrown = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=server1');
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(401);
      expect(await (thrown as Response).json()).toEqual({ error: 'Unauthorized' });
    });

    it('rejects with HTTP 403 when the session role is below operator', async () => {
      authResult = authUser('viewer');
      const thrown = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=server1');
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(403);
      expect(await (thrown as Response).json()).toEqual({ error: 'Insufficient permissions' });
    });

    it('returns an identical 401 rejection regardless of the supplied host name', async () => {
      authResult = null;
      const first = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=server1');
      const second = await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=does-not-exist');
      expect(first).toBeInstanceOf(Response);
      expect(second).toBeInstanceOf(Response);
      expect((second as Response).status).toBe((first as Response).status);
      expect(await (second as Response).text()).toBe(await (first as Response).text());
    });

    it('rejects before any host lookup or keypair work when unauthenticated', async () => {
      authResult = null;
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));

      await upgradeAndCatch('http://localhost:3000/api/docker-exec/abc123?host=server1');

      expect(mockFindByName).not.toHaveBeenCalled();
      expect(mockGetPrivateKeyForHost).not.toHaveBeenCalled();
      expect(mockSignAgentJwt).not.toHaveBeenCalled();
      expect(constructedWebSockets).toHaveLength(0);
    });
  });

  describe('open', () => {
    it('closes with 1011 "Unknown host" when host is not in the registry', async () => {
      mockFindByName.mockImplementation(async () => null);
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=missing' });

      await handler.open(peer);

      expect(peer.close).toHaveBeenCalledWith(1011, 'Unknown host');
      expect(constructedWebSockets).toHaveLength(0);
    });

    it('closes with 1011 "No agent keypair for host" when no keypair exists', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => null);
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });

      await handler.open(peer);

      expect(peer.close).toHaveBeenCalledWith(1011, 'No agent keypair for host');
      expect(constructedWebSockets).toHaveLength(0);
    });

    it('transforms http:// agent URL to ws:// when opening the upstream WebSocket', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1&shell=bash&cols=100&rows=30' });

      await handler.open(peer);

      expect(constructedWebSockets).toHaveLength(1);
      expect(constructedWebSockets[0]!.url).toBe('ws://agent.local:9000/exec/abc123?shell=bash&cols=100&rows=30');
    });

    it('transforms https:// agent URL to wss:// when opening the upstream WebSocket', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'https://agent.example.com' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc%2Fid?host=server1' });

      await handler.open(peer);

      expect(constructedWebSockets[0]!.url.startsWith('wss://agent.example.com/exec/')).toBe(true);
      const init = constructedWebSockets[0]!.init as { tls?: { ca?: string; rejectUnauthorized?: boolean } };
      expect(init.tls?.ca).toBe('FAKE-PEM');
      expect(init.tls?.rejectUnauthorized).toBe(true);
    });

    it('closes with 1011 naming the TLS recovery steps when a wss agent URL has no pinned cert', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'https://agent.example.com' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      mockGetCertForHost.mockImplementation(async () => null);
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });

      await handler.open(peer);

      expect(constructedWebSockets).toHaveLength(0);
      const closeMock = peer.close as unknown as ReturnType<typeof mock>;
      expect(closeMock).toHaveBeenCalledWith(
        1011,
        'No pinned TLS certificate. See the agent TLS recovery steps in the self-hosting guide.',
      );
    });

    it('closes with 1011 when the stored certificate is whitespace only', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'https://agent.example.com' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      mockGetCertForHost.mockImplementation(async () => '   ');
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });

      await handler.open(peer);

      expect(constructedWebSockets).toHaveLength(0);
      const closeMock = peer.close as unknown as ReturnType<typeof mock>;
      expect(closeMock).toHaveBeenCalledWith(1011, expect.stringContaining('No pinned TLS certificate'));
    });

    it('attaches the agent JWT as a Bearer Authorization header', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      mockSignAgentJwt.mockImplementation(async () => 'jwt-xyz');
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });

      await handler.open(peer);

      const init = constructedWebSockets[0]!.init as { headers?: Record<string, string> };
      expect(init.headers?.Authorization).toBe('Bearer jwt-xyz');
    });

    it('closes with 1011 "Internal error" when the open handler throws unexpectedly', async () => {
      mockFindByName.mockImplementation(async () => { throw new Error('DB unavailable') });
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });

      await handler.open(peer);

      expect(peer.close).toHaveBeenCalledWith(1011, 'Internal error');
    });
  });

  describe('message', () => {
    async function openSessionThenGetPeer(): Promise<FakePeer> {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });
      await handler.open(peer);
      // Upstream is OPEN by default on the mock.
      return peer;
    }

    it('drops messages when no upstream entry exists for the peer', () => {
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1', id: 'no-upstream' });
      const msg: FakeMessage = { text: () => 'whatever' };
      expect(() => handler.message(peer, msg)).not.toThrow();
    });

    it('forwards ArrayBuffer payload to the upstream WebSocket as-is', async () => {
      const peer = await openSessionThenGetPeer();
      const ab = new Uint8Array([0x68, 0x69]).buffer;
      const msg: FakeMessage = { rawData: ab, text: () => '' };
      handler.message(peer, msg);
      expect(constructedWebSockets[0]!.send).toHaveBeenCalledWith(ab);
    });

    it('forwards Buffer payload by wrapping it in a Uint8Array', async () => {
      const peer = await openSessionThenGetPeer();
      const buf = Buffer.from([1, 2, 3, 4]);
      const msg: FakeMessage = { rawData: buf, text: () => '' };
      handler.message(peer, msg);

      const sendArg = constructedWebSockets[0]!.send.mock.calls[0]?.[0];
      expect(sendArg).toBeInstanceOf(Uint8Array);
      expect(Array.from(sendArg as Uint8Array)).toEqual([1, 2, 3, 4]);
    });

    it('falls back to message.text() when rawData is absent', async () => {
      const peer = await openSessionThenGetPeer();
      const msg: FakeMessage = { rawData: null, text: () => 'ls -la' };
      handler.message(peer, msg);
      expect(constructedWebSockets[0]!.send).toHaveBeenCalledWith('ls -la');
    });
  });

  describe('close', () => {
    it('closes the upstream WebSocket and removes the connection map entry', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1', id: 'peer-close' });
      await handler.open(peer);
      const upstream = constructedWebSockets[0]!;

      handler.close(peer);

      expect(upstream.close).toHaveBeenCalledWith(1000);

      // Second close: a subsequent message should be a no-op (entry deleted).
      handler.message(peer, { text: () => 'after-close' });
      // upstream.send count should not have increased from this message.
      expect(upstream.send).not.toHaveBeenCalled();
    });
  });

  describe('error', () => {
    it('closes the upstream WebSocket with 1011 and removes the connection map entry', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1', id: 'peer-error' });
      await handler.open(peer);
      const upstream = constructedWebSockets[0]!;

      handler.error(peer);

      expect(upstream.close).toHaveBeenCalledWith(1011);

      handler.message(peer, { text: () => 'after-error' });
      expect(upstream.send).not.toHaveBeenCalled();
    });

    it('logs the peer error message when an error argument is provided', async () => {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1', id: 'peer-err-log' });
      await handler.open(peer);

      const wsErr = Object.assign(new Error('peer disconnected unexpectedly'), { type: 'WSError' });
      handler.error(peer, wsErr);

      expect(console.error).toHaveBeenCalled();
    });
  });

  describe('agentWs event handlers', () => {
    async function openAndGetUpstream(): Promise<{ peer: FakePeer; upstream: ConstructedWs }> {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const peer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1' });
      await handler.open(peer);
      return { peer, upstream: constructedWebSockets[0]! };
    }

    it('forwards ArrayBuffer from agent as Uint8Array to peer.send', async () => {
      const { peer, upstream } = await openAndGetUpstream();
      upstream.onmessage?.({ data: new ArrayBuffer(4) });
      const arg = peer.send.mock.calls[0]?.[0];
      expect(arg).toBeInstanceOf(Uint8Array);
      expect((arg as Uint8Array).length).toBe(4);
    });

    it('forwards non-ArrayBuffer data from agent directly to peer.send', async () => {
      const { peer, upstream } = await openAndGetUpstream();
      upstream.onmessage?.({ data: 'hello from agent' });
      expect(peer.send).toHaveBeenCalledWith('hello from agent');
    });

    it('closes agentWs with 1001 and logs when peer.send throws', async () => {
      await openAndGetUpstream();
      const throwingPeer = makePeer({ url: 'http://localhost:3000/api/docker-exec/abc123?host=server1', id: 'peer-throw' });
      throwingPeer.send = mock(() => { throw new Error('peer gone'); });
      // Re-open with the throwing peer to register it under a new peer.id.
      constructedWebSockets.length = 0;
      await handler.open(throwingPeer);
      const throwingUpstream = constructedWebSockets[0]!;

      throwingUpstream.onmessage?.({ data: new ArrayBuffer(4) });

      expect(throwingUpstream.close).toHaveBeenCalledWith(1001);
      expect(console.error).toHaveBeenCalled();
    });

    it('propagates agentWs close code and reason to peer.close', async () => {
      const { peer, upstream } = await openAndGetUpstream();
      upstream.onclose?.({ code: 1011, reason: 'Shell exited' });
      expect(peer.close).toHaveBeenCalledWith(1011, 'Shell exited');
    });

    it('closes peer with 1011 "Agent connection error" and logs when agentWs fires onerror', async () => {
      const { peer, upstream } = await openAndGetUpstream();
      const errEvent = Object.assign(new Event('error'), { error: new Error('connection refused') });
      upstream.onerror?.(errEvent);
      expect(peer.close).toHaveBeenCalledWith(1011, 'Agent connection error');
      expect(console.error).toHaveBeenCalled();
    });
  });

  describe('clampDim via open query params', () => {
    async function openWithDims(cols: string | null, rows: string | null): Promise<string> {
      mockFindByName.mockImplementation(async () => ({ name: 'server1', agentUrl: 'http://agent.local:9000' }));
      mockGetPrivateKeyForHost.mockImplementation(async () => ({}));
      const params = new URLSearchParams({ host: 'server1' });
      if (cols !== null) params.set('cols', cols);
      if (rows !== null) params.set('rows', rows);
      const peer = makePeer({ url: `http://localhost:3000/api/docker-exec/abc123?${params.toString()}` });
      await handler.open(peer);
      return constructedWebSockets[0]!.url;
    }

    it('clamps cols=0 to 1 in agent URL', async () => {
      const url = await openWithDims('0', '24');
      expect(url).toContain('cols=1');
    });

    it('clamps cols=501 to 500 in agent URL', async () => {
      const url = await openWithDims('501', '24');
      expect(url).toContain('cols=500');
    });

    it('falls back to cols=80 when cols is NaN (non-numeric string)', async () => {
      const url = await openWithDims('abc', '24');
      expect(url).toContain('cols=80');
    });

    it('falls back to cols=80 when cols param is absent', async () => {
      const url = await openWithDims(null, '24');
      expect(url).toContain('cols=80');
    });
  });
});
