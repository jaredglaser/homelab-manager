import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';

const pool = { marker: 'pool' };
const processPostReceive = mock(async (..._args: unknown[]) => {});

class FakeDeployRepository {
  constructor(readonly pool: unknown) {}
}

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({
  ...real,
  databaseConnectionManager: { getClient: async () => ({ getPool: () => pool }) },
}));
mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({
  ...real,
  loadDatabaseConfig: () => ({}),
}));
mockModule<typeof import('@/lib/database/repositories/git-token-repository')>(
  '@/lib/database/repositories/git-token-repository',
  (real) => ({
    ...real,
    GitTokenRepository: class {
      updateLastUsed = async () => {};
    },
  }),
);
mockModule<typeof import('@/lib/database/repositories/user-repository')>(
  '@/lib/database/repositories/user-repository',
  (real) => ({
    ...real,
    UserRepository: class {
      findById = async () => ({ id: 1, email: 'a@example.com', name: 'A', role: 'admin' });
    },
  }),
);
mockModule<typeof import('@/lib/git/git-token-auth')>('@/lib/git/git-token-auth', (real) => ({
  ...real,
  findMatchingGitToken: async () => ({ userId: 1, tokenId: 1 }),
}));
mockModule<typeof import('@/lib/database/repositories/deploy-repository')>(
  '@/lib/database/repositories/deploy-repository',
  (real) => ({ ...real, DeployRepository: FakeDeployRepository as never }),
);
mockModule<typeof import('@/lib/config/git-config')>('@/lib/config/git-config', (real) => ({
  ...real,
  loadGitConfig: () => ({ repoName: 'stacks', repoPath: '/tmp/stacks.git' }) as never,
}));
mockModule<typeof import('@/lib/git/init-repo')>('@/lib/git/init-repo', (real) => ({
  ...real,
  ensureRepoInitialized: async () => {},
}));
mockModule<typeof import('@/lib/git/git-server')>('@/lib/git/git-server', (real) => ({
  ...real,
  handleReceivePack: async () => ({
    response: new Response('ok'),
    oldHead: 'a'.repeat(40),
    newHead: 'b'.repeat(40),
  }),
}));
mockModule<typeof import('@/lib/git/post-receive-handler')>('@/lib/git/post-receive-handler', (real) => ({
  ...real,
  processPostReceive: processPostReceive as never,
}));

const { Route } = await import('../git.$');

type PostHandler = (ctx: { request: Request }) => Promise<Response>;

describe('git route receive-pack', () => {
  beforeEach(() => {
    processPostReceive.mockClear();
  });

  it('passes a DeployRepository built on the database pool to processPostReceive', async () => {
    const post = (Route.options as unknown as { server: { handlers: { POST: PostHandler } } }).server.handlers.POST;
    const response = await post({
      request: new Request('http://localhost/api/git/stacks/git-receive-pack', {
        method: 'POST',
        headers: { Authorization: 'Bearer token' },
        body: 'x',
      }),
    });

    expect(response.status).toBe(200);
    expect(processPostReceive).toHaveBeenCalledTimes(1);
    const [repoPath, oldHead, newHead, deps] = processPostReceive.mock.calls[0] as [
      string,
      string,
      string,
      { deployRepo: FakeDeployRepository },
    ];
    expect(repoPath).toBe('/tmp/stacks.git');
    expect(oldHead).toBe('a'.repeat(40));
    expect(newHead).toBe('b'.repeat(40));
    expect(deps.deployRepo).toBeInstanceOf(FakeDeployRepository);
    expect(deps.deployRepo.pool).toBe(pool);
  });
});
