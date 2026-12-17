import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { csrfMiddleware } from '@/middleware/csrf-middleware';
import { noStoreMiddleware } from '@/middleware/no-store-middleware';
import { startInstance } from '@/start';

type RequestServer = (ctx: {
  request: Pick<Request, 'url' | 'headers'>;
  handlerType: 'serverFn' | 'router';
  next: () => unknown;
}) => unknown;
const server = csrfMiddleware.options.server as unknown as RequestServer;

const PASSED = 'passed';
const appUrl = 'http://homelab.local:3000/_serverFn/abc';
const upstreamUrl = 'http://127.0.0.1:3977/_serverFn/abc';
const publicOrigin = 'http://192.168.1.20:3978';

// The Happy-DOM preload's Request drops Origin and Sec-Fetch-Site, the two headers under test.
function requestWith(url: string, headers: Record<string, string>): Pick<Request, 'url' | 'headers'> {
  const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { url, headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null } as Headers };
}

async function run(
  headers: Record<string, string>,
  { url = appUrl, handlerType = 'serverFn' }: { url?: string; handlerType?: 'serverFn' | 'router' } = {},
) {
  const outcome = await server({ request: requestWith(url, headers), handlerType, next: () => PASSED });
  return outcome instanceof Response ? outcome.status : outcome;
}

let savedRedirectUri: string | undefined;
beforeEach(() => {
  savedRedirectUri = process.env.OIDC_REDIRECT_URI;
  delete process.env.OIDC_REDIRECT_URI;
});
afterEach(() => {
  if (savedRedirectUri === undefined) delete process.env.OIDC_REDIRECT_URI;
  else process.env.OIDC_REDIRECT_URI = savedRedirectUri;
});

describe('csrfMiddleware', () => {
  it('runs after noStoreMiddleware on every request in src/start.ts', async () => {
    const options = await startInstance.getOptions();
    expect(options.requestMiddleware).toEqual([noStoreMiddleware, csrfMiddleware]);
  });

  it('refuses a server-function call the browser marks cross-site or same-site', async () => {
    expect(await run({ 'Sec-Fetch-Site': 'cross-site' })).toBe(403);
    expect(await run({ 'Sec-Fetch-Site': 'same-site' })).toBe(403);
  });

  it('lets a call from the app itself through', async () => {
    expect(await run({ 'Sec-Fetch-Site': 'same-origin' })).toBe(PASSED);
  });

  it('falls back to Origin, then Referer, when the browser sends no Sec-Fetch-Site', async () => {
    expect(await run({ Origin: 'http://evil.example' })).toBe(403);
    expect(await run({ Origin: 'http://homelab.local:3000' })).toBe(PASSED);
    expect(await run({ Referer: 'http://homelab.local:3000/hosts' })).toBe(PASSED);
    expect(await run({ Referer: 'http://evil.example/page' })).toBe(403);
  });

  it('refuses a call with none of Sec-Fetch-Site, Origin and Referer', async () => {
    expect(await run({})).toBe(403);
  });

  it('leaves page requests alone', async () => {
    expect(await run({ 'Sec-Fetch-Site': 'cross-site' }, { handlerType: 'router' })).toBe(PASSED);
  });
});

describe('csrfMiddleware behind a plain-HTTP proxy that rewrites Host', () => {
  it('accepts the OIDC_REDIRECT_URI origin as the Origin or the Referer', async () => {
    process.env.OIDC_REDIRECT_URI = `${publicOrigin}/api/auth/callback`;
    expect(await run({ Origin: publicOrigin }, { url: upstreamUrl })).toBe(PASSED);
    expect(await run({ Referer: `${publicOrigin}/settings` }, { url: upstreamUrl })).toBe(PASSED);
    expect(await run({ Origin: 'http://evil.example' }, { url: upstreamUrl })).toBe(403);
    expect(await run({ 'Sec-Fetch-Site': 'cross-site' }, { url: upstreamUrl })).toBe(403);
  });

  it('refuses the public origin when OIDC_REDIRECT_URI is unset', async () => {
    expect(await run({ Origin: publicOrigin }, { url: upstreamUrl })).toBe(403);
    expect(await run({ Origin: 'http://127.0.0.1:3977' }, { url: upstreamUrl })).toBe(PASSED);
  });

  it('ignores a malformed or non-http OIDC_REDIRECT_URI instead of throwing or matching more', async () => {
    for (const bad of ['not a url', 'javascript:alert(1)', 'data:text/plain,x']) {
      process.env.OIDC_REDIRECT_URI = bad;
      expect(await run({ Origin: publicOrigin }, { url: upstreamUrl })).toBe(403);
      expect(await run({ Origin: 'null' }, { url: upstreamUrl })).toBe(403);
      expect(await run({ Origin: 'http://127.0.0.1:3977' }, { url: upstreamUrl })).toBe(PASSED);
    }
  });
});
