import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { executeMiddleware } from '@tanstack/start-client-core';
import { getStartContext, runWithStartContext } from '@tanstack/start-storage-context';
import { z } from 'zod';
import { mockModule } from '@/lib/test/mock-module';
import type * as StartServerCore from '@tanstack/start-server-core';
import type * as SessionManager from '@/lib/auth/session-manager';
import type * as AuthConfig from '@/lib/config/auth-config';
import type { AuthenticatedSession, Role } from '@/lib/auth/types';

mockModule<typeof StartServerCore>('@tanstack/start-server-core', (real) => ({
  ...real,
  getRequest: () => getStartContext().request,
}));

let databaseDown = false;
const signedIn = new Map<string, AuthenticatedSession>();
mockModule<typeof AuthConfig>('@/lib/config/auth-config', (real) => ({
  ...real,
  isAuthDisabled: () => false,
  isSecureCookie: () => false,
}));
mockModule<typeof SessionManager>('@/lib/auth/session-manager', (real) => ({
  ...real,
  buildSessionManager: mock(async () => ({
    validateSession: async (token: string) => {
      if (databaseDown) throw new Error('connect ECONNREFUSED');
      return signedIn.get(token) ?? null;
    },
  })),
}));

const { ACTION_ID_HEADER } = await import('@/middleware/action-id-middleware');
const { KEEP_ANSWER_MS } = await import('@/lib/run-once');
const { AuthError } = await import('@/middleware/auth-middleware');
const { roleMiddleware } = await import('@/lib/auth/role-middleware');
const { ForbiddenError } = await import('@/lib/auth/require-role');
const { startInstance } = await import('@/start');

type Middlewares = Parameters<typeof executeMiddleware>[0];
type Options = Parameters<typeof executeMiddleware>[2];
type Outcome = { result?: unknown; error?: unknown; sendContext?: unknown };

async function runChain(env: 'client' | 'server', middlewares: unknown[], options: object, request = new Request('http://localhost/')): Promise<Outcome> {
  const startOptions = await startInstance.getOptions();
  const context = {
    getRouter: () => {
      throw new Error('no router in this test');
    },
    request,
    startOptions,
    contextAfterGlobalMiddlewares: {},
    executedRequestMiddlewares: new Set(),
    handlerType: 'serverFn' as const,
  };
  return (await runWithStartContext(context, () =>
    executeMiddleware(middlewares as Middlewares, env, options as Options),
  ));
}

/** Sends a request through every middleware of `src/start.ts` and then the sign-in and role checks, as the server does for an action. */
function send(
  handler: () => unknown,
  { id, session, fn = 'triggerDeploy', method = 'POST', data, validator }: {
    id?: string;
    session?: string;
    fn?: string;
    method?: 'GET' | 'POST';
    data?: unknown;
    validator?: z.ZodType;
  },
): Promise<Outcome> {
  const headers = new Headers();
  if (id) headers.set(ACTION_ID_HEADER, id);
  if (session) headers.set('cookie', `session=${session}`);
  // A plain object, because Happy-DOM's Request drops the cookie header.
  const request = { method, headers } as Request;
  const last = { options: { validator, server: async (ctx: object) => ({ ...ctx, result: await handler() }) } };
  return runChain('server', [roleMiddleware('admin'), last], { data, method, serverFnMeta: { id: fn } }, request);
}

function signIn(token: string, userId: number, role: Role = 'admin'): void {
  signedIn.set(token, {
    user: { id: userId, email: `${token}@example.com`, name: token, role },
    session: { id: token, remainingMs: 3_600_000 },
  });
}

let count = 0;
let id = '';

beforeEach(() => {
  id = `press-${++count}`;
  databaseDown = false;
  signedIn.clear();
  signIn('ann', 1);
  signIn('ben', 2);
});

describe('the id of an action in the browser', () => {
  async function headersOfCall(method: 'GET' | 'POST'): Promise<Headers> {
    let sent: HeadersInit | undefined;
    const fetcher = {
      options: {
        client: (ctx: { headers?: HeadersInit }) => {
          sent = ctx.headers;
          return { ...ctx, result: 'sent' };
        },
      },
    };
    const outcome = await runChain('client', [fetcher], { method });
    expect(outcome.result).toBe('sent');
    return new Headers(sent);
  }

  it('is on every action, and each press has its own', async () => {
    const first = (await headersOfCall('POST')).get(ACTION_ID_HEADER);
    const second = (await headersOfCall('POST')).get(ACTION_ID_HEADER);
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(second).toMatch(/^[0-9a-f]{32}$/);
    expect(second).not.toBe(first);
  });

  it('is made without crypto.randomUUID, which a page opened over plain http does not have', async () => {
    const randomUUID = spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new TypeError('crypto.randomUUID is not a function');
    });
    try {
      expect((await headersOfCall('POST')).has(ACTION_ID_HEADER)).toBe(true);
    } finally {
      randomUUID.mockRestore();
    }
  });

  it('is not sent with a read', async () => {
    expect((await headersOfCall('GET')).has(ACTION_ID_HEADER)).toBe(false);
  });
});

describe('a repeated request on the server', () => {
  it('waits for the running action and gets its answer', async () => {
    const running = Promise.withResolvers<string>();
    const handler = mock(() => running.promise);

    const first = send(handler, { id, session: 'ann' });
    const repeat = send(handler, { id, session: 'ann' });
    running.resolve('deploy 7');

    expect((await first).result).toBe('deploy 7');
    expect((await repeat).result).toBe('deploy 7');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keeps the answer but not the input of the first request', async () => {
    const call = { id, session: 'ann', data: { password: 'pasted' } };
    await send(() => 'saved', call);
    expect(await send(() => 'saved', call)).toEqual({ result: 'saved', sendContext: undefined });
  });

  it('gets the same error when the action failed', async () => {
    const failure = new Error('box is not answering');
    const handler = mock(() => Promise.reject(failure));

    expect((await send(handler, { id, session: 'ann' })).error).toBe(failure);
    expect((await send(handler, { id, session: 'ann' })).error).toBe(failure);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('gets the worded error for a value that was not accepted', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const call = { id, session: 'ann', data: { name: 1 }, validator: z.object({ name: z.string() }) };
      const first = await send(() => 'saved', call);
      const repeat = await send(() => 'saved', call);
      expect(first.error).toMatchObject({ code: 'invalid_input', field: 'name' });
      expect(repeat.error).toEqual(first.error);
    } finally {
      errorSpy.mockRestore();
    }
  });

  describe('after the action ended', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([
      ['succeeded', () => Promise.resolve('token')],
      ['failed', () => Promise.reject(new Error('failed'))],
    ])('gets the answer for one minute, then it is gone (action %s)', async (_name, action) => {
      const handler = mock(action);
      const first = await send(handler, { id, session: 'ann' });

      jest.advanceTimersByTime(KEEP_ANSWER_MS - 1000);
      const repeat = await send(handler, { id, session: 'ann' });
      expect(repeat.result).toBe(first.result);
      expect(repeat.error).toBe(first.error);
      expect(handler).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(2000);
      await send(handler, { id, session: 'ann' });
      expect(handler).toHaveBeenCalledTimes(2);
    });
  });
});

describe('a request that is not a repeat runs', () => {
  it.each([
    ['another session', { session: 'ben' }],
    ['another action', { fn: 'createGitToken' }],
    ['another id', { id: 'another-press' }],
  ])('%s', async (_name, change) => {
    const handler = mock(() => 'run');
    await send(() => 'answer of the first', { id, session: 'ann' });
    expect((await send(handler, { id, session: 'ann', ...change })).result).toBe('run');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('no id, as a page sends that was open during the update', async () => {
    const handler = mock(() => 'run');
    await send(handler, { session: 'ann' });
    await send(handler, { session: 'ann' });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('a read', async () => {
    const handler = mock(() => 'run');
    await send(handler, { id, session: 'ann', method: 'GET' });
    await send(handler, { id, session: 'ann', method: 'GET' });
    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('a known id without a valid session', () => {
  it('is refused without a cookie', async () => {
    await send(() => 'secret token', { id, session: 'ann' });
    const outcome = await send(() => 'secret token', { id });
    expect(outcome.error).toBeInstanceOf(AuthError);
    expect(outcome.result).toBeUndefined();
  });

  it('is refused when the session ended since the first request', async () => {
    await send(() => 'secret token', { id, session: 'ann' });
    signedIn.delete('ann');
    const outcome = await send(() => 'secret token', { id, session: 'ann' });
    expect(outcome.error).toBeInstanceOf(AuthError);
    expect(outcome.result).toBeUndefined();
  });

  it('is refused when the role changed since the first request', async () => {
    await send(() => 'secret token', { id, session: 'ann' });
    signIn('ann', 1, 'viewer');
    const outcome = await send(() => 'secret token', { id, session: 'ann' });
    expect(outcome.error).toBeInstanceOf(ForbiddenError);
    expect(outcome.result).toBeUndefined();
  });

  it.each([
    ['the session is not valid', () => signedIn.delete('ann')],
    ['the database cannot be reached', () => (databaseDown = true)],
  ])('leaves nothing behind in memory when %s, so the same id runs later', async (_name, refuse) => {
    refuse();
    expect((await send(() => 'run', { id, session: 'ann' })).error).toBeInstanceOf(Error);
    databaseDown = false;
    signIn('ann', 1);
    expect((await send(() => 'run', { id, session: 'ann' })).result).toBe('run');
  });
});
