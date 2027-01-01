import { describe, expect, test } from 'bun:test';
import { isUnlabeledFileRequest } from '../vite-dev-by-ip';

const get = (url: string, headers = {}) => ({ method: 'GET', url, headers: { accept: '*/*', ...headers } });

describe('isUnlabeledFileRequest', () => {
  test.each([
    '/src/client.tsx',
    '/node_modules/.vite/deps/react.js?v=1a2b3c',
    '/src/lib/api/client.ts',
    '/src/App.css',
  ])('leaves the file %s to Vite', (url) => {
    expect(isUnlabeledFileRequest(get(url))).toBe(true);
  });

  test.each([
    ['a page', get('/stacks')],
    ['a page with a dot in its address', get('/stacks/my.app', { accept: 'text/html,*/*;q=0.8' })],
    ['an API address with a dot', get('/api/docker-exec/web.1')],
    ['a server function whose input ends in a dot and a word', get('/_serverFn/abc?payload=nas.local')],
    ['a server function that changes something', { ...get('/_serverFn/abc.def'), method: 'POST' }],
    ['a request that carries the header', get('/src/client.tsx', { 'sec-fetch-dest': 'script' })],
  ])('does not touch %s', (_name, request) => {
    expect(isUnlabeledFileRequest(request)).toBe(false);
  });

  test('finds the API below a base path', () => {
    expect(isUnlabeledFileRequest(get('/app/api/git/a.git'), '/app/')).toBe(false);
    expect(isUnlabeledFileRequest(get('/app/src/client.tsx'), '/app/')).toBe(true);
  });
});
