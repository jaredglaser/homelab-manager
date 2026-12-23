import { describe, it, test, expect, mock, beforeEach } from 'bun:test';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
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
let openRepository: () => Promise<string>;
mockModule<typeof import('@/lib/git/stacks-repository')>('@/lib/git/stacks-repository', (real) => ({
  ...real,
  openStacksRepository: () => openRepository(),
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

type Handler = (ctx: { request: Request }) => Promise<Response>;

const handlers = (Route.options as unknown as { server: { handlers: { GET: Handler; POST: Handler } } }).server.handlers;

function gitRequest(path: string, method: 'GET' | 'POST'): Request {
  return new Request(`http://localhost/api/git/stacks/${path}`, {
    method,
    headers: { Authorization: 'Bearer token' },
    ...(method === 'POST' ? { body: 'x' } : {}),
  });
}

beforeEach(() => {
  openRepository = async () => '/tmp/stacks.git';
});

describe('git route while the stacks repository is missing', () => {
  test.each([
    ['clone or fetch', 'info/refs?service=git-upload-pack', 'GET'],
    ['push', 'info/refs?service=git-receive-pack', 'GET'],
    ['fetch of the pack', 'git-upload-pack', 'POST'],
    ['push of the pack', 'git-receive-pack', 'POST'],
  ] as const)('refuses a %s with the reason', async (_label, path, method) => {
    openRepository = () => Promise.reject(new TaggedServerError('stacks_repository_missing', 'refused'));
    const response = await handlers[method]({ request: gitRequest(path, method) });

    expect(response.status).toBe(503);
    expect(response.headers.get('Content-Type')).toStartWith('text/plain');
    expect(await response.text()).toBe(
      'The stacks repository is not in its folder. Check that its storage is mounted, then restart the web container.',
    );
  });

  it('does not report another failure as a missing repository', async () => {
    openRepository = () => Promise.reject(new Error('database is down'));
    const request = gitRequest('info/refs?service=git-upload-pack', 'GET');
    const failure = await handlers.GET({ request }).catch((err: unknown) => err);
    expect(String(failure)).toContain('database is down');
  });
});

describe('git route receive-pack', () => {
  beforeEach(() => {
    processPostReceive.mockClear();
  });

  it('passes a DeployRepository built on the database pool to processPostReceive', async () => {
    const response = await handlers.POST({ request: gitRequest('git-receive-pack', 'POST') });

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
