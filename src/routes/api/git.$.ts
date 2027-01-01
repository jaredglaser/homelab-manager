import { createFileRoute } from '@tanstack/react-router';
import type { AuthUser } from '@/lib/auth/types';

/**
 * Extract the raw token from the Authorization header.
 * Supports Bearer and Basic (password field) auth schemes.
 * Returns null if the header is missing or uses an unsupported scheme.
 */
function extractToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) return null;

  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice('Bearer '.length);
  }

  if (authHeader.startsWith('Basic ')) {
    // Git sends Basic auth as base64(username:password), the token is the password
    try {
      const decoded = atob(authHeader.slice('Basic '.length));
      const colonIndex = decoded.indexOf(':');
      return colonIndex >= 0 ? decoded.slice(colonIndex + 1) : decoded;
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Authenticate git HTTP requests using per-user git tokens.
 * CRITICAL: Pushes can trigger auto-deploys, so this endpoint must be authenticated.
 *
 * Auth flow:
 * 1. Extract token from Bearer or Basic auth
 * 2. Indexed lookup by token_hash
 * 3. On match: resolve user, check role, update last_used_at
 * 4. On no match: 401
 *
 * This path never loads the master keyring, so git pushes keep working when
 * MASTER_KEY is unavailable.
 *
 * Returns the authenticated user on success, or a Response on failure.
 */
async function authenticateRequest(request: Request): Promise<AuthUser | Response> {
  const providedToken = extractToken(request);

  if (!providedToken) {
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="git"' },
    });
  }

  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { GitTokenRepository } = await import(
    '@/lib/database/repositories/git-token-repository'
  );
  const { UserRepository } = await import(
    '@/lib/database/repositories/user-repository'
  );
  const { requireRole } = await import('@/lib/auth/require-role');
  const { findMatchingGitToken } = await import('@/lib/git/git-token-auth');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const pool = dbClient.getPool();

  const gitTokenRepo = new GitTokenRepository(pool);
  const userRepo = new UserRepository(pool);

  const match = await findMatchingGitToken(providedToken, gitTokenRepo);

  if (!match) {
    // 401 lets git CLI re-prompt for credentials on token mismatch
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="git"' },
    });
  }

  const userRow = await userRepo.findById(match.userId);
  if (!userRow) {
    return new Response('Forbidden', { status: 403 });
  }

  const user: AuthUser = {
    id: userRow.id,
    email: userRow.email,
    name: userRow.name,
    role: userRow.role,
  };

  try {
    requireRole('admin', 'operator')(user);
  } catch {
    return new Response('Forbidden', { status: 403 });
  }

  // Update last_used_at non-blocking; auth has already succeeded.
  gitTokenRepo.updateLastUsed(match.tokenId).catch((err) => {
    console.error(
      `[GitAuth] Failed to update last_used_at for token ${match.tokenId}:`,
      err instanceof Error ? err.message : err,
    );
  });

  return user;
}

async function createDeployRepository() {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import(
    '@/lib/database/repositories/deploy-repository'
  );
  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  return new DeployRepository(dbClient.getPool());
}

async function serveStacksRepository(serve: (repoPath: string) => Promise<Response>): Promise<Response> {
  const { openStacksRepository } = await import('@/lib/git/stacks-repository');
  const { isStacksRepositoryMissing, STACKS_REPOSITORY_MISSING_MESSAGE } = await import('@/lib/errors/server-fn-error-copy');
  try {
    return await serve(await openStacksRepository());
  } catch (err) {
    if (!isStacksRepositoryMissing(err)) throw err;
    // The production server sends an unset type as application/octet-stream, and git prints only text/plain.
    return new Response(STACKS_REPOSITORY_MISSING_MESSAGE, { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }
}

export const Route = createFileRoute('/api/git/$')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const authResult = await authenticateRequest(request);
        if (authResult instanceof Response) return authResult;

        const { STACKS_REPO_NAME } = await import('@/lib/config/git-config');
        const { parseGitPath, isGitInfoRefsRequest } = await import(
          '@/lib/git/git-http'
        );
        const { handleInfoRefs } = await import('@/lib/git/git-server');

        const url = new URL(request.url);
        const pathInfo = parseGitPath(url.pathname);

        if (!pathInfo) {
          return new Response('Not Found', { status: 404 });
        }

        if (!isGitInfoRefsRequest('GET', pathInfo.action)) {
          return new Response('Method Not Allowed', { status: 405 });
        }

        if (pathInfo.repo !== STACKS_REPO_NAME) {
          return new Response('Not Found', { status: 404 });
        }

        const service = url.searchParams.get('service');
        if (!service) {
          return new Response('Service parameter required', { status: 400 });
        }

        return await serveStacksRepository((repoPath) => handleInfoRefs(repoPath, service));
      },

      POST: async ({ request }) => {
        const authResult = await authenticateRequest(request);
        if (authResult instanceof Response) return authResult;

        const { STACKS_REPO_NAME } = await import('@/lib/config/git-config');
        const {
          parseGitPath,
          isGitUploadPackRequest,
          isGitReceivePackRequest,
        } = await import('@/lib/git/git-http');
        const {
          handleUploadPack,
          handleReceivePack,
        } = await import('@/lib/git/git-server');

        const url = new URL(request.url);
        const pathInfo = parseGitPath(url.pathname);

        if (!pathInfo) {
          return new Response('Not Found', { status: 404 });
        }

        if (pathInfo.repo !== STACKS_REPO_NAME) {
          return new Response('Not Found', { status: 404 });
        }

        if (isGitUploadPackRequest('POST', pathInfo.action)) {
          return await serveStacksRepository((repoPath) => handleUploadPack(repoPath, request.body));
        }

        if (isGitReceivePackRequest('POST', pathInfo.action)) {
          const { processPostReceive } = await import(
            '@/lib/git/post-receive-handler'
          );

          const { finishBeforeExit } = await import('@/lib/running-work');

          const deployRepo = await createDeployRepository();

          return await finishBeforeExit(serveStacksRepository(async (repoPath) => {
            // HEAD before/after are captured inside the repo lock by
            // handleReceivePack so a concurrent push can't skew the diff range.
            const { response, oldHead, newHead } = await handleReceivePack(request.body);

            if (oldHead && newHead && oldHead !== newHead) {
              finishBeforeExit(processPostReceive(repoPath, oldHead, newHead, { deployRepo })).catch((err) => {
                console.error(
                  `[GitServer] Post-receive failed for ${oldHead}..${newHead}:`,
                  err instanceof Error ? err.message : err,
                  err instanceof Error ? err.stack : '',
                );
              });
            }

            return response;
          }));
        }

        return new Response('Not Found', { status: 404 });
      },
    },
  },
});
