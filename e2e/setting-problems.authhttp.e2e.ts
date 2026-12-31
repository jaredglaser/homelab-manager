import { get } from 'node:http';
import { expect, test } from '@playwright/test';
import { SETTING_PROBLEM_COPY, SETTING_PROBLEMS_HEADING } from '../src/lib/errors/setting-problem-copy';

const BASE = 'http://localhost:3203';

function webSocketStatus(path: string): Promise<number | undefined> {
  const headers = {
    connection: 'Upgrade',
    upgrade: 'websocket',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    accept: 'text/html',
  };
  return new Promise((resolve, reject) => {
    get(`${BASE}${path}`, { headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      })
      .on('error', reject);
  });
}

test('a wrong master key opens the page that names it, at every address', async ({ page }) => {
  for (const path of ['/', '/docker', '/api/auth/login']) {
    const response = await page.goto(`${BASE}${path}`);
    expect(response?.status()).toBe(503);
    await expect(page.getByRole('heading', { name: SETTING_PROBLEMS_HEADING })).toBeVisible();
    await expect(page.getByRole('paragraph')).toHaveText(SETTING_PROBLEM_COPY.invalidMasterKey('MASTER_KEY').replaceAll('`', ''));
  }
});

test('nothing else answers while the master key is wrong', async ({ request }) => {
  for (const path of ['/api/health', '/_serverFn/any', '/api/git/stacks/info/refs?service=git-upload-pack']) {
    expect((await request.get(`${BASE}${path}`)).status()).toBe(503);
  }
  expect(await webSocketStatus('/api/mux')).toBe(503);
  expect(await webSocketStatus('/api/docker-exec/abc?host=any')).toBe(503);
});
