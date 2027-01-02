import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { mockStacksRepositoryRecord, recordedRepository, resetRecordedRepository } from '@/lib/test/stacks-repository-record';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { SYNTHETIC_ADMIN } from '@/lib/auth/types';
import type { AuthUser } from '@/lib/auth/types';
import { withStartContext, runRoleMiddlewareOnClientPath } from '@/lib/test/start-context';
import * as requireRoleModule from '@/lib/auth/require-role';
import { mockModule } from '@/lib/test/mock-module';
import type * as ManualCheck from '@/lib/image-updates/manual-check';

// Inject a synthetic admin user so requireRole checks pass in tests.
// `activeUser` is read at call time, so `withUser` can swap the role for one call.
//
// In tests (no Babel transform), createServerFn's client middleware path calls
// extractedFn(payload) where payload.context = sendContext (starts empty). The
// server handler receives that empty context, so context.user is undefined unless
// we also inject the user on the client path via options.client.
//
// The middleware shape must match TanStack's flattenMiddlewares expectations:
// an object with options.server and/or options.client, and options.middleware undefined.
let activeUser: AuthUser = SYNTHETIC_ADMIN;

async function withUser<T>(user: AuthUser, run: () => Promise<T>): Promise<T> {
  activeUser = user;
  try {
    return await run();
  } finally {
    activeUser = SYNTHETIC_ADMIN;
  }
}

runRoleMiddlewareOnClientPath();
mockStacksRepositoryRecord();

mockModule<typeof import('@/middleware/auth-middleware')>('@/middleware/auth-middleware', (real) => ({ ...real, 
  authMiddleware: {
    options: {
      type: 'function',
      // client path: inject user into sendContext so handler receives context.user
      client: async ({ next, sendContext }: { next: (opts: { sendContext: unknown }) => unknown; sendContext: unknown }) => {
        return next({ sendContext: { ...(sendContext as Record<string, unknown>), user: activeUser } });
      },
      // server path: inject user into context (used when middleware runs server-side)
      server: async ({ next, context }: { next: (opts: { context: unknown }) => unknown; context: unknown }) => {
        return next({ context: { ...(context as Record<string, unknown>), user: activeUser } });
      },
    },
  },
  AuthError: class AuthError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = 'AuthError';
    }
  },
}));

// stackSecretsMiddleware is used by some stacks functions; mock it so it injects
// a minimal context (pool/keyring) without needing a real DB connection.
mockModule<typeof import('@/middleware/stack-secrets-middleware')>('@/middleware/stack-secrets-middleware', (real) => ({ ...real, 
  stackSecretsMiddleware: {
    options: {
      type: 'function',
      client: async ({ next, sendContext }: { next: (opts: { sendContext: unknown }) => unknown; sendContext: unknown }) => {
        return next({ sendContext: { ...(sendContext as Record<string, unknown>), pool: null, keyring: null } });
      },
      server: async ({ next, context }: { next: (opts: { context: unknown }) => unknown; context: unknown }) => {
        return next({ context: { ...(context as Record<string, unknown>), pool: null, keyring: null } });
      },
    },
  },
  resetStackSecretsMiddlewareState: () => {},
}));

const mockGetStackSummaries = mock(() => Promise.resolve([
  { name: 'nginx', status: 'running', host: 'server1', lastDeployed: '2026-01-01T00:00:00Z' },
]));
const mockGetStackDetailByName = mock(() => Promise.resolve({
  name: 'nginx',
  composeContent: 'version: "3"',
  variables: {},
}));
const mockTriggerStackDeploy = mock(() => Promise.resolve({ deployId: 42, status: 'succeeded' as const, logs: 'deployed ok' }));
const mockGetStackDeployHistory = mock(() => Promise.resolve([
  { id: 1, stack: 'nginx', action: 'deploy', status: 'success', timestamp: '2026-01-01T00:00:00Z' },
]));
const mockSaveStackComposeFile = mock(() => Promise.resolve({ commitSha: 'abc123' }));
const mockCreateStackInRepo = mock(() => Promise.resolve({ commitSha: 'abc123' }));
const mockDeleteStackFromRepo = mock((): Promise<{ status: 'removed'; commitSha: string } | { status: 'teardown-pending'; deployId: number }> =>
  Promise.resolve({ status: 'removed' as const, commitSha: 'abc123' }),
);
const mockGetManagedHostNames = mock(() => Promise.resolve(['server1']));
const mockResolveDeleteStack = mock(() =>
  Promise.resolve({ status: 'removed' as const, commitSha: 'abc123' }),
);
const mockResumePendingDeploy = mock(() => Promise.resolve({ deployId: 7, status: 'succeeded' as const, logs: 'ok' }));
const mockCancelStackDeploy = mock(() => Promise.resolve({ deployId: 42 }));
const mockRejectPendingDeploy = mock(() => Promise.resolve({ deployId: 7 }));
const mockControlStackForHost = mock(() => Promise.resolve(undefined));
const mockScanStackDrift = mock(() => Promise.resolve({
  items: [],
  summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
  scanErrors: [],
  hostAnomalies: [],
}));
const mockResolveStackDriftItem = mock((input: { host: string; stack: string; kind: string; resolution: string }) =>
  Promise.resolve({
    ...input,
    recoveryCommitSha: null,
    commitSha: null,
    deployId: null,
    deployStatus: null,
    deployLogs: null,
  }),
);

mockModule<typeof import('@/lib/stacks/stack-service')>('@/lib/stacks/stack-service', (real) => ({ ...real, 
  getStackSummaries: mockGetStackSummaries,
  getStackDetailByName: mockGetStackDetailByName,
  triggerStackDeploy: mockTriggerStackDeploy,
  getStackDeployHistory: mockGetStackDeployHistory,
  saveStackComposeFile: mockSaveStackComposeFile,
  createStackInRepo: mockCreateStackInRepo,
  deleteStackFromRepo: mockDeleteStackFromRepo,
  getManagedHostNames: mockGetManagedHostNames,
  resolveDeleteStack: mockResolveDeleteStack,
  resumePendingDeploy: mockResumePendingDeploy,
  cancelStackDeploy: mockCancelStackDeploy,
  rejectPendingDeploy: mockRejectPendingDeploy,
  controlStackForHost: mockControlStackForHost,
  scanStackDrift: mockScanStackDrift,
  resolveStackDriftItem: mockResolveStackDriftItem,
}));

const mockRunManualImageUpdateCheck = mock(() => Promise.resolve({ summaries: [], checked: 2, failed: 0 }));

mockModule<typeof ManualCheck>('@/lib/image-updates/manual-check', (real) => ({ ...real,
  runManualImageUpdateCheck: mockRunManualImageUpdateCheck,
}));

/**
 * Server function tests for stack management.
 *
 * Mocks the stack-service module to avoid database/git dependencies.
 * Tests exports and handler delegation to the stack-service layer.
 *
 * Note: createServerFn() handlers run in test context but the wrapper
 * does not return handler results. Input validation (zod schemas) is
 * applied by the framework at the network boundary, not in direct calls.
 * We verify delegation by asserting mock call counts and arguments.
 */
describe('stacks.functions module', () => {
  beforeEach(() => {
    mockGetStackSummaries.mockClear();
    mockGetStackDetailByName.mockClear();
    mockTriggerStackDeploy.mockClear();
    mockGetStackDeployHistory.mockClear();
    mockSaveStackComposeFile.mockClear();
    mockCreateStackInRepo.mockClear();
    mockDeleteStackFromRepo.mockClear();
    mockGetManagedHostNames.mockClear();
    mockResolveDeleteStack.mockClear();
    mockResumePendingDeploy.mockClear();
    mockRejectPendingDeploy.mockClear();
    mockControlStackForHost.mockClear();
    mockScanStackDrift.mockClear();
    mockResolveStackDriftItem.mockClear();
    mockRunManualImageUpdateCheck.mockClear();
  });

  describe('exports', () => {
    it('exports listStacks server function', async () => {
      const mod = await import('../functions');
      expect(mod.listStacks).toBeDefined();
      expect(typeof mod.listStacks).toBe('function');
    });

    it('exports getStackDetail server function', async () => {
      const mod = await import('../functions');
      expect(mod.getStackDetail).toBeDefined();
      expect(typeof mod.getStackDetail).toBe('function');
    });

    it('exports triggerDeploy server function', async () => {
      const mod = await import('../functions');
      expect(mod.triggerDeploy).toBeDefined();
      expect(typeof mod.triggerDeploy).toBe('function');
    });

    it('exports getDeployHistory server function', async () => {
      const mod = await import('../functions');
      expect(mod.getDeployHistory).toBeDefined();
      expect(typeof mod.getDeployHistory).toBe('function');
    });

    it('exports saveComposeFile server function', async () => {
      const mod = await import('../functions');
      expect(mod.saveComposeFile).toBeDefined();
      expect(typeof mod.saveComposeFile).toBe('function');
    });

    it('exports controlStack server function', async () => {
      const mod = await import('../functions');
      expect(mod.controlStack).toBeDefined();
      expect(typeof mod.controlStack).toBe('function');
    });
  });

  describe('listStacks', () => {
    it('delegates to getStackSummaries', async () => {
      const { listStacks } = await import('../functions');
      await withStartContext(() => listStacks({}));
      expect(mockGetStackSummaries).toHaveBeenCalledTimes(1);
    });
  });

  describe('getStackDetail', () => {
    it('delegates to getStackDetailByName with stackName', async () => {
      const { getStackDetail } = await import('../functions');
      await withStartContext(() => getStackDetail({ data: { stackName: 'nginx' } }));
      expect(mockGetStackDetailByName).toHaveBeenCalledTimes(1);
      expect(mockGetStackDetailByName).toHaveBeenCalledWith('nginx');
    });

    it('passes through different stack names', async () => {
      const { getStackDetail } = await import('../functions');
      await withStartContext(() => getStackDetail({ data: { stackName: 'redis' } }));
      expect(mockGetStackDetailByName).toHaveBeenCalledWith('redis');
    });
  });

  describe('triggerDeploy', () => {
    it('delegates to triggerStackDeploy with deploy action', async () => {
      const { triggerDeploy } = await import('../functions');
      await withStartContext(() =>
        triggerDeploy({
          data: { stack: 'nginx', host: 'server1', action: 'deploy' },
        }),
      );
      expect(mockTriggerStackDeploy).toHaveBeenCalledTimes(1);
      expect(mockTriggerStackDeploy).toHaveBeenCalledWith({
        stack: 'nginx',
        host: 'server1',
        action: 'deploy',
      });
    });

    it('delegates with teardown action', async () => {
      const { triggerDeploy } = await import('../functions');
      await withStartContext(() =>
        triggerDeploy({
          data: { stack: 'nginx', host: 'server1', action: 'teardown' },
        }),
      );
      expect(mockTriggerStackDeploy).toHaveBeenCalledWith({
        stack: 'nginx',
        host: 'server1',
        action: 'teardown',
      });
    });

  });

  describe('scanDrift', () => {
    it('is a GET', async () => {
      const { scanDrift } = await import('../functions');
      expect(scanDrift).toHaveProperty('method', 'GET');
    });

    it('delegates to scanStackDrift', async () => {
      const { scanDrift } = await import('../functions');
      await withStartContext(() => scanDrift());
      expect(mockScanStackDrift).toHaveBeenCalledTimes(1);
    });

    it('rejects a viewer without reaching the service', async () => {
      const { scanDrift } = await import('../functions');
      const viewer: AuthUser = { ...SYNTHETIC_ADMIN, role: 'viewer' };

      await expect(
        withUser(viewer, () => withStartContext(() => scanDrift())),
      ).rejects.toThrow('Insufficient permissions');
      expect(mockScanStackDrift).not.toHaveBeenCalled();
    });
  });

  describe('resolveDrift', () => {
    it('delegates the validated payload to resolveStackDriftItem', async () => {
      const { resolveDrift } = await import('../functions');
      await withStartContext(() =>
        resolveDrift({ data: { host: 'server1', stack: 'nginx', kind: 'untracked', resolution: 'remove' } }),
      );
      expect(mockResolveStackDriftItem).toHaveBeenCalledWith({
        host: 'server1',
        stack: 'nginx',
        kind: 'untracked',
        resolution: 'remove',
      });
    });

    it('gates on the operator role', async () => {
      const requireRoleSpy = spyOn(requireRoleModule, 'requireRole');
      const { resolveDrift } = await import('../functions');
      try {
        await withStartContext(() =>
          resolveDrift({ data: { host: 'server1', stack: 'nginx', kind: 'ghost', resolution: 'trust_repo' } }),
        );
        expect(requireRoleSpy).toHaveBeenCalledWith('admin', 'operator');
      } finally {
        requireRoleSpy.mockRestore();
      }
    });

    it('refuses a viewer', async () => {
      const requireRoleSpy = spyOn(requireRoleModule, 'requireRole').mockReturnValue(() => {
        throw new requireRoleModule.ForbiddenError();
      });
      const { resolveDrift } = await import('../functions');
      try {
        await expect(
          withStartContext(() =>
            resolveDrift({ data: { host: 'server1', stack: 'nginx', kind: 'ghost', resolution: 'trust_repo' } }),
          ),
        ).rejects.toThrow(/Insufficient permissions/);
      } finally {
        requireRoleSpy.mockRestore();
      }
      expect(mockResolveStackDriftItem).not.toHaveBeenCalled();
    });
  });

  describe('checkImageUpdates', () => {
    const payload = { stack: 'nginx', host: 'server1', image: 'nginx:1.27' };

    it('refuses a viewer before any registry check runs', async () => {
      const { checkImageUpdates } = await import('../functions');
      const viewer: AuthUser = { ...SYNTHETIC_ADMIN, role: 'viewer' };

      const error = await withUser(viewer, () => withStartContext(() => checkImageUpdates({ data: payload })))
        .catch((err: unknown) => err);
      expect(error).toBeInstanceOf(requireRoleModule.ForbiddenError);
      expect(mockRunManualImageUpdateCheck).not.toHaveBeenCalled();
    });

    it.each(['admin', 'operator'] as const)('lets an %s run the check', async (role) => {
      const { checkImageUpdates } = await import('../functions');
      const user: AuthUser = { ...SYNTHETIC_ADMIN, role };

      await withUser(user, () => withStartContext(() => checkImageUpdates({ data: payload })));

      expect(mockRunManualImageUpdateCheck).toHaveBeenCalledWith('nginx', 'server1', 'nginx:1.27', undefined);
    });

    it('passes on that the check runs before an update', async () => {
      const { checkImageUpdates } = await import('../functions');
      await withUser(SYNTHETIC_ADMIN, () => withStartContext(() => checkImageUpdates({ data: { stack: 'nginx', host: 'server1', beforeUpdate: true } })));
      expect(mockRunManualImageUpdateCheck).toHaveBeenCalledWith('nginx', 'server1', undefined, true);
    });
  });

  describe('controlStack', () => {
    it('delegates start action for stack scope', async () => {
      const { controlStack } = await import('../functions');
      await withStartContext(() =>
        controlStack({
          data: { stack: 'nginx', host: 'server1', action: 'start', scope: 'stack' },
        }),
      );
      expect(mockControlStackForHost).toHaveBeenCalledTimes(1);
      expect(mockControlStackForHost).toHaveBeenCalledWith(
        'server1',
        'start',
        { stack: 'nginx', scope: 'stack' },
      );
    });

    it('delegates stop action for service scope', async () => {
      const { controlStack } = await import('../functions');
      await withStartContext(() =>
        controlStack({
          data: { stack: 'nginx', host: 'server1', action: 'stop', scope: 'service', service: 'web' },
        }),
      );
      expect(mockControlStackForHost).toHaveBeenCalledWith(
        'server1',
        'stop',
        { stack: 'nginx', scope: 'service', service: 'web' },
      );
    });

    it('delegates restart action for stack scope', async () => {
      const { controlStack } = await import('../functions');
      await withStartContext(() =>
        controlStack({
          data: { stack: 'myapp', host: 'host2', action: 'restart', scope: 'stack' },
        }),
      );
      expect(mockControlStackForHost).toHaveBeenCalledWith(
        'host2',
        'restart',
        { stack: 'myapp', scope: 'stack' },
      );
    });

    it('propagates error from controlStackForHost', async () => {
      mockControlStackForHost.mockRejectedValueOnce(new Error('agent unreachable'));
      const { controlStack } = await import('../functions');
      await expect(
        withStartContext(() =>
          controlStack({ data: { stack: 'nginx', host: 'server1', action: 'start', scope: 'stack' } }),
        )
      ).rejects.toThrow('agent unreachable');
    });
  });

  describe('getDeployHistory', () => {
    it('delegates to getStackDeployHistory with stackName and limit', async () => {
      const { getDeployHistory } = await import('../functions');
      await withStartContext(() => getDeployHistory({ data: { stackName: 'nginx', limit: 50 } }));
      expect(mockGetStackDeployHistory).toHaveBeenCalledTimes(1);
      expect(mockGetStackDeployHistory).toHaveBeenCalledWith('nginx', 50);
    });

    it('passes through stackName correctly', async () => {
      const { getDeployHistory } = await import('../functions');
      await withStartContext(() => getDeployHistory({ data: { stackName: 'postgres', limit: 10 } }));
      expect(mockGetStackDeployHistory).toHaveBeenCalledWith('postgres', 10);
    });
  });

  describe('saveComposeFile', () => {
    it('delegates to saveStackComposeFile with stackName and content', async () => {
      const { saveComposeFile } = await import('../functions');
      await withStartContext(() =>
        saveComposeFile({
          data: { stackName: 'nginx', content: 'version: "3.8"' },
        }),
      );
      expect(mockSaveStackComposeFile).toHaveBeenCalledTimes(1);
      expect(mockSaveStackComposeFile).toHaveBeenCalledWith('nginx', 'version: "3.8"');
    });

    it('handles empty content string', async () => {
      const { saveComposeFile } = await import('../functions');
      await withStartContext(() => saveComposeFile({ data: { stackName: 'nginx', content: '' } }));
      expect(mockSaveStackComposeFile).toHaveBeenCalledWith('nginx', '');
    });
  });

  describe('resumeDeploy', () => {
    it('delegates to resumePendingDeploy with deployId', async () => {
      const { resumeDeploy } = await import('../functions');
      await withStartContext(() => resumeDeploy({ data: { deployId: 42 } }));
      expect(mockResumePendingDeploy).toHaveBeenCalledTimes(1);
      expect(mockResumePendingDeploy).toHaveBeenCalledWith(42);
    });

    it('propagates service errors (e.g. non-pending status)', async () => {
      mockResumePendingDeploy.mockImplementationOnce(() =>
        Promise.reject(new Error('Deploy is not pending (status: succeeded)'))
      );
      const { resumeDeploy } = await import('../functions');
      await expect(withStartContext(() => resumeDeploy({ data: { deployId: 42 } }))).rejects.toThrow(
        'Deploy is not pending (status: succeeded)'
      );
    });

    it('propagates service errors when deploy is missing', async () => {
      mockResumePendingDeploy.mockImplementationOnce(() =>
        Promise.reject(new Error('Deploy 999 not found'))
      );
      const { resumeDeploy } = await import('../functions');
      await expect(withStartContext(() => resumeDeploy({ data: { deployId: 999 } }))).rejects.toThrow(
        'Deploy 999 not found'
      );
    });
  });

  describe('rejectDeploy', () => {
    it('delegates to rejectPendingDeploy with deployId', async () => {
      const { rejectDeploy } = await import('../functions');
      await withStartContext(() => rejectDeploy({ data: { deployId: 42 } }));
      expect(mockRejectPendingDeploy).toHaveBeenCalledTimes(1);
      expect(mockRejectPendingDeploy).toHaveBeenCalledWith(42);
    });

    it('propagates service errors (e.g. non-pending status)', async () => {
      mockRejectPendingDeploy.mockImplementationOnce(() =>
        Promise.reject(new Error('Deploy is not pending (status: in_progress)'))
      );
      const { rejectDeploy } = await import('../functions');
      await expect(withStartContext(() => rejectDeploy({ data: { deployId: 42 } }))).rejects.toThrow(
        'Deploy is not pending (status: in_progress)'
      );
    });

    it('propagates service errors when deploy is missing', async () => {
      mockRejectPendingDeploy.mockImplementationOnce(() =>
        Promise.reject(new Error('Deploy 999 not found'))
      );
      const { rejectDeploy } = await import('../functions');
      await expect(withStartContext(() => rejectDeploy({ data: { deployId: 999 } }))).rejects.toThrow(
        'Deploy 999 not found'
      );
    });
  });

  describe('cancelDeploy', () => {
    it('delegates to cancelStackDeploy with deployId', async () => {
      const { cancelDeploy } = await import('../functions');
      await withStartContext(() => cancelDeploy({ data: { deployId: 42 } }));
      expect(mockCancelStackDeploy).toHaveBeenCalledWith(42);
    });
  });

  describe('deleteStack', () => {
    it('delegates to deleteStackFromRepo with teardown=true and returns teardown-pending', async () => {
      mockDeleteStackFromRepo.mockImplementationOnce(() =>
        Promise.resolve({ status: 'teardown-pending' as const, deployId: 42 }),
      );
      const { deleteStack } = await import('../functions');
      await withStartContext(() => deleteStack({ data: { stackName: 'nginx', teardown: true } }));
      expect(mockDeleteStackFromRepo).toHaveBeenCalledWith('nginx', true);
    });
  });

  describe('service error propagation', () => {
    it('listStacks propagates service errors', async () => {
      mockGetStackSummaries.mockImplementationOnce(() =>
        Promise.reject(new Error('Database connection failed'))
      );
      const { listStacks } = await import('../functions');
      await expect(withStartContext(() => listStacks({}))).rejects.toThrow('Database connection failed');
    });

    it('getStackDetail propagates service errors', async () => {
      mockGetStackDetailByName.mockImplementationOnce(() =>
        Promise.reject(new Error('Git repo not found'))
      );
      const { getStackDetail } = await import('../functions');
      await expect(
        withStartContext(() => getStackDetail({ data: { stackName: 'missing' } }))
      ).rejects.toThrow('Git repo not found');
    });

    it('triggerDeploy propagates service errors', async () => {
      mockTriggerStackDeploy.mockImplementationOnce(() =>
        Promise.reject(new Error('Agent unreachable'))
      );
      const { triggerDeploy } = await import('../functions');
      await expect(
        withStartContext(() => triggerDeploy({ data: { stack: 'nginx', host: 'server1', action: 'deploy' } }))
      ).rejects.toThrow('Agent unreachable');
    });

    it('updateStackSettings is refused while the stacks repository is missing, and creates nothing', async () => {
      const reposDir = mkdtempSync(join(getTestTmpDir(), 'stack-settings-'));
      process.env.GIT_REPOS_DIR = reposDir;
      recordedRepository.id = 'an-id-no-folder-has';
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const { updateStackSettings } = await import('../functions');

      const refusal = await withStartContext(() => updateStackSettings({ data: { stackName: 'nginx', host: 'server1', autoDeploy: true } }))
        .catch((err: unknown) => err);

      expect(refusal).toMatchObject({ code: 'stacks_repository_missing', message: STACKS_ACTION_REFUSED_MESSAGE });
      expect(readdirSync(reposDir)).toEqual([]);
      errorSpy.mockRestore();
      resetRecordedRepository();
      delete process.env.GIT_REPOS_DIR;
      rmSync(reposDir, { recursive: true });
    });

    it('saveComposeFile propagates service errors', async () => {
      mockSaveStackComposeFile.mockImplementationOnce(() =>
        Promise.reject(new Error('Commit failed'))
      );
      const { saveComposeFile } = await import('../functions');
      await expect(
        withStartContext(() => saveComposeFile({ data: { stackName: 'nginx', content: 'bad' } }))
      ).rejects.toThrow('Commit failed');
    });

    it('getDeployHistory propagates service errors', async () => {
      mockGetStackDeployHistory.mockImplementationOnce(() =>
        Promise.reject(new Error('Query timeout'))
      );
      const { getDeployHistory } = await import('../functions');
      await expect(
        withStartContext(() => getDeployHistory({ data: { stackName: 'nginx', limit: 10 } }))
      ).rejects.toThrow('Query timeout');
    });
  });
});
