import { describe, expect, it } from 'bun:test';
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
const url = 'http://homelab.local:3000/_serverFn/abc';

// The Happy-DOM preload's Request drops Origin and Sec-Fetch-Site, the two headers under test.
function requestWith(headers: Record<string, string>): Pick<Request, 'url' | 'headers'> {
  const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { url, headers: { get: (name: string) => lower.get(name.toLowerCase()) ?? null } as Headers };
}

async function run(headers: Record<string, string>, handlerType: 'serverFn' | 'router' = 'serverFn') {
  const outcome = await server({ request: requestWith(headers), handlerType, next: () => PASSED });
  return outcome instanceof Response ? outcome.status : outcome;
}

describe('csrfMiddleware', () => {
  it('runs after noStoreMiddleware in src/start.ts, so its 403 is no-store too', async () => {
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

  it('falls back to Origin when the browser sends no Sec-Fetch-Site', async () => {
    expect(await run({ Origin: 'http://evil.example' })).toBe(403);
    expect(await run({ Origin: 'http://homelab.local:3000' })).toBe(PASSED);
  });

  it('refuses a call with neither header', async () => {
    expect(await run({})).toBe(403);
  });

  it('leaves page requests alone', async () => {
    expect(await run({ 'Sec-Fetch-Site': 'cross-site' }, 'router')).toBe(PASSED);
  });
});
