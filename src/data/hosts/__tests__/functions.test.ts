import { describe, it, expect, mock, beforeEach, spyOn, afterAll } from 'bun:test';
import { generateKeyPair } from 'jose';
import { SYNTHETIC_ADMIN } from '@/lib/auth/types';
import type { AuthUser, Role } from '@/lib/auth/types';
import { withStartContext, runRoleMiddlewareOnClientPath } from '@/lib/test/start-context';
import { mockModule } from '@/lib/test/mock-module';
import { ForbiddenError } from '@/lib/auth/require-role';
import type * as AuthMiddleware from '@/middleware/auth-middleware';
import type * as DatabaseClient from '@/lib/clients/database-client';
import type * as DatabaseConfig from '@/lib/config/database-config';
import type * as MasterKey from '@/lib/crypto/master-key';
import type * as HostRepository from '@/lib/database/repositories/host-repository';
import type * as AgentKeypairsRepository from '@/lib/database/repositories/agent-keypairs-repository';
import type * as AgentProvisioningService from '@/lib/services/agent-provisioning-service';
import type * as AgentHealthService from '@/lib/services/agent-health-service';

let activeUser: AuthUser = SYNTHETIC_ADMIN;

async function withRole<T>(role: Role, run: () => Promise<T>): Promise<T> {
  activeUser = { ...SYNTHETIC_ADMIN, role };
  try {
    return await run();
  } finally {
    activeUser = SYNTHETIC_ADMIN;
  }
}

type Next = (opts: { sendContext?: unknown; context?: unknown }) => unknown;

runRoleMiddlewareOnClientPath();

mockModule<typeof AuthMiddleware>('@/middleware/auth-middleware', (real) => ({ ...real,
  authMiddleware: {
    options: {
      type: 'function',
      client: ({ next, sendContext }: { next: Next; sendContext: unknown }) =>
        next({ sendContext: { ...(sendContext as Record<string, unknown>), user: activeUser } }),
      server: ({ next, context }: { next: Next; context: unknown }) =>
        next({ context: { ...(context as Record<string, unknown>), user: activeUser } }),
    },
  },
}));

const PIN = 'stored certificate';
const mockQuery = mock(() => Promise.resolve({ rows: [{ cert_pem: PIN }] }));
const mockGetClient = mock(() => Promise.resolve({ getPool: () => ({ query: mockQuery }) }));

mockModule<typeof DatabaseClient>('@/lib/clients/database-client', (real) => ({ ...real,
  databaseConnectionManager: { getClient: mockGetClient },
}));

mockModule<typeof DatabaseConfig>('@/lib/config/database-config', (real) => ({ ...real,
  loadDatabaseConfig: () => ({}),
}));

const mockLoadMasterKeyring = mock<typeof MasterKey.loadMasterKeyring>(() => Promise.reject(new Error('no master key in tests')));
mockModule<typeof MasterKey>('@/lib/crypto/master-key', (real) => ({ ...real,
  loadMasterKeyring: mockLoadMasterKeyring,
}));

const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
mockModule<typeof AgentKeypairsRepository>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({ ...real,
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = () => Promise.resolve(privateKey);
  },
}));

const mockProvisionHostTls = mock(() => Promise.reject(new Error('not in these tests')));
mockModule<typeof AgentProvisioningService>('@/lib/services/agent-provisioning-service', (real) => ({ ...real,
  provisionHostTls: mockProvisionHostTls,
}));

const host = {
  id: 7,
  name: 'server1',
  agentUrl: 'https://server1:9443',
  status: 'healthy',
};
const mockFindById = mock(() => Promise.resolve(host));
const mockUpdateHealth = mock(() => Promise.resolve());
const mockUpdateAgentInfo = mock(() => Promise.resolve());
let settleRun: (settled: unknown) => void = () => undefined;
const mockSettle = mock((_id: number, _startedAt: Date, settled: unknown) => Promise.resolve(settleRun(settled)));

mockModule<typeof HostRepository>(
  '@/lib/database/repositories/host-repository',
  (real) => ({ ...real,
    HostRepository: class {
      findById = mockFindById;
      updateHealth = mockUpdateHealth;
      updateAgentInfo = mockUpdateAgentInfo;
      claimAgentUpdate = () => Promise.resolve(true);
      claimTlsEnrollment = () => Promise.resolve(true);
      settleAgentUpdate = mockSettle;
      settleTlsEnrollment = mockSettle;
    },
  }),
);

const mockCheckAgentHealth = mock(() => Promise.resolve({ healthy: true, version: '1.2.3' }));

mockModule<typeof AgentHealthService>('@/lib/services/agent-health-service', (real) => ({ ...real,
  checkAgentHealth: mockCheckAgentHealth,
}));

describe('checkHostHealth', () => {
  const infoSpy = spyOn(console, 'info');

  beforeEach(() => {
    infoSpy.mockImplementation(() => undefined);
    mockGetClient.mockClear();
    mockFindById.mockClear();
    mockUpdateHealth.mockClear();
    mockUpdateAgentInfo.mockClear();
    mockCheckAgentHealth.mockClear();
  });

  afterAll(() => {
    infoSpy.mockRestore();
  });

  it('refuses a viewer without probing the agent or writing health', async () => {
    const { checkHostHealth } = await import('../functions');
    const error = await withRole('viewer', () =>
      withStartContext(() => checkHostHealth({ data: { hostId: 7 } })),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(mockGetClient).not.toHaveBeenCalled();
    expect(mockCheckAgentHealth).not.toHaveBeenCalled();
    expect(mockUpdateHealth).not.toHaveBeenCalled();
    expect(mockUpdateAgentInfo).not.toHaveBeenCalled();
  });

  it.each(['admin', 'operator'] as const)('probes the agent and stores its health for an %s', async (role) => {
    const { checkHostHealth } = await import('../functions');
    await withRole(role, () => withStartContext(() => checkHostHealth({ data: { hostId: 7 } })));
    expect(mockFindById).toHaveBeenCalledWith(7);
    expect(mockCheckAgentHealth).toHaveBeenCalledWith('https://server1:9443', undefined, fetch, undefined, PIN);
    expect(mockUpdateHealth).toHaveBeenCalledWith(7, { status: 'healthy', failure: null }, 'https://server1:9443');
    expect(mockUpdateAgentInfo).toHaveBeenCalledWith(7, { version: '1.2.3' });
  });
});

describe('updateAgent', () => {
  beforeEach(() => {
    mockGetClient.mockClear();
    mockCheckAgentHealth.mockClear();
  });

  it('is a POST, so the browser never resends it on its own', async () => {
    const { updateAgent } = await import('../functions');
    expect(updateAgent.method).toBe('POST');
  });

  it.each(['viewer', 'operator'] as const)('refuses a %s before it reaches the database or the agent', async (role) => {
    const { updateAgent } = await import('../functions');
    const error = await withRole(role, () =>
      withStartContext(() => updateAgent({ data: { hostId: 7 } })),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(mockGetClient).not.toHaveBeenCalled();
    expect(mockCheckAgentHealth).not.toHaveBeenCalled();
  });

  it('lets an admin through to the handler', async () => {
    const { updateAgent } = await import('../functions');
    const error = await withRole('admin', () =>
      withStartContext(() => updateAgent({ data: { hostId: 7 } })),
    ).catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(ForbiddenError);
    expect(mockGetClient).toHaveBeenCalled();
  });
});

describe('rotateHostTls', () => {
  beforeEach(() => {
    mockGetClient.mockClear();
  });

  it('is a POST, so a proxy or the browser never resends a request that starts an enrollment', async () => {
    const { rotateHostTls } = await import('../functions');
    expect(rotateHostTls.method).toBe('POST');
  });

  it.each([
    ['viewer', { hostId: 7 }],
    ['operator', { hostId: 7 }],
    ['operator', { hostId: 7, acceptPlaintextEnrollment: true }],
  ] as const)('refuses a %s before it reaches the database, with or without the plain HTTP confirmation', async (role, data) => {
    const { rotateHostTls } = await import('../functions');
    const error = await withRole(role, () =>
      withStartContext(() => rotateHostTls({ data })),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(mockGetClient).not.toHaveBeenCalled();
  });

  it('lets an admin through to the handler', async () => {
    const { rotateHostTls } = await import('../functions');
    const error = await withRole('admin', () =>
      withStartContext(() => rotateHostTls({ data: { hostId: 7 } })),
    ).catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(ForbiddenError);
    expect(mockGetClient).toHaveBeenCalled();
  });
});

describe('when the pinned certificate cannot be read', () => {
  const errorSpy = spyOn(console, 'error');

  beforeEach(() => {
    errorSpy.mockImplementation(() => undefined);
    mockProvisionHostTls.mockClear();
    mockLoadMasterKeyring.mockResolvedValueOnce({} as MasterKey.MasterKeyring);
    mockQuery.mockRejectedValue(new Error('connection terminated'));
  });

  afterAll(() => {
    errorSpy.mockRestore();
  });

  async function settledAfter(start: () => Promise<unknown>): Promise<unknown> {
    const settled = new Promise((resolve) => { settleRun = resolve; });
    await withRole('admin', () => withStartContext(start));
    return await settled;
  }

  it('ends an agent update in certificate_unread', async () => {
    const { updateAgent } = await import('../functions');
    expect(await settledAfter(() => updateAgent({ data: { hostId: 7 } }))).toEqual({
      state: 'done',
      result: { healthy: false, code: 'certificate_unread', message: '' },
    });
  });

  it('stops an enrollment before it contacts the agent', async () => {
    const { rotateHostTls } = await import('../functions');
    expect(await settledAfter(() => rotateHostTls({ data: { hostId: 7 } }))).toEqual({ state: 'errored' });
    expect(mockProvisionHostTls).not.toHaveBeenCalled();
  });
});
