import { describe, it, test, expect, beforeEach } from 'bun:test';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { mockModule } from '@/lib/test/mock-module';

const pool = { marker: 'pool' };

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
let openRepository: () => Promise<string>;
mockModule<typeof import('@/lib/git/stacks-repository')>('@/lib/git/stacks-repository', (real) => ({
  ...real,
  openStacksRepository: () => openRepository(),
}));
mockModule<typeof import('@/lib/git/git-server')>('@/lib/git/git-server', (real) => ({
  ...real,
  handleReceivePack: async () => new Response('pushed'),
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
    expect(response.headers.get('Content-Type')).toBe('text/plain');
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
  it('answers a push with what git said', async () => {
    const response = await handlers.POST({ request: gitRequest('git-receive-pack', 'POST') });
    expect(await response.text()).toBe('pushed');
  });
});
