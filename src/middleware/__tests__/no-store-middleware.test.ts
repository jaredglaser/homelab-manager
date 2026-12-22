import { describe, expect, it, mock } from 'bun:test';
import { mockModule } from '@/lib/test/mock-module';
import type * as ReactStartServer from '@tanstack/react-start/server';

const calls: string[] = [];
const setResponseHeader = mock((name: string, value: string) => {
  calls.push(`header ${name}: ${value}`);
});
mockModule<typeof ReactStartServer>('@tanstack/react-start/server', (real) => ({
  ...real,
  setResponseHeader,
}));

const { noStoreMiddleware } = await import('@/middleware/no-store-middleware');
const { csrfMiddleware } = await import('@/middleware/csrf-middleware');
const { startInstance } = await import('@/start');

type RequestServer = (ctx: { handlerType: 'serverFn' | 'router'; next: () => unknown }) => Promise<unknown>;
const server = noStoreMiddleware.options.server as unknown as RequestServer;

describe('noStoreMiddleware', () => {
  it('runs on every request in src/start.ts, ahead of csrfMiddleware so a refused call is no-store too', async () => {
    const options = await startInstance.getOptions();
    expect(options.requestMiddleware).toEqual([noStoreMiddleware, csrfMiddleware]);
  });

  it('sets Cache-Control: no-store on a server-function reply before any later middleware or the function runs', async () => {
    calls.length = 0;
    const result = { response: new Response(null) };
    const returned = await server({
      handlerType: 'serverFn',
      next: () => {
        calls.push('next');
        return result;
      },
    });
    expect(calls).toEqual(['header Cache-Control: no-store', 'next']);
    expect(returned).toBe(result);
  });

  it('leaves page and asset requests alone', async () => {
    calls.length = 0;
    await server({
      handlerType: 'router',
      next: () => {
        calls.push('next');
        return {};
      },
    });
    expect(calls).toEqual(['next']);
  });
});
