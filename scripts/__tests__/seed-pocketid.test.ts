import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', 'dev', 'seed-pocketid.sh');

let checkout: string;
let pocketId: Server;
let clientExists: boolean;
let secretsCreated: number;
let knownSecrets: { id: string; prefix: string }[];
let tokensFail: boolean;

beforeEach(async () => {
  checkout = mkdtempSync(join(tmpdir(), 'seed-pocketid-'));
  clientExists = false;
  secretsCreated = 0;
  knownSecrets = [];
  tokensFail = false;
  pocketId = createServer((request, response) => {
    const route = `${request.method} ${request.url}`;
    let body: object = { id: 'some-id', data: [] };
    if (!request.url?.startsWith('/api/admin/')) response.statusCode = 404;
    if (route === 'GET /api/admin/clients' && clientExists) body = { data: [{ id: 'homelab-manager-dev' }] };
    if (route === 'POST /api/admin/clients') clientExists = true;
    if (route === 'GET /api/admin/clients/homelab-manager-dev') body = { credentials: { secrets: knownSecrets } };
    if (route === 'GET /api/admin/clients/homelab-manager-dev/secrets') body = knownSecrets;
    if (route.startsWith('DELETE /api/admin/clients/homelab-manager-dev/secrets/')) {
      knownSecrets = knownSecrets.filter(({ id }) => !route.endsWith(`/${id}`));
    }
    if (route === 'POST /api/admin/clients/homelab-manager-dev/secrets') {
      if (knownSecrets.length >= 20) response.statusCode = 400;
      const secret = `pid_cs_${++secretsCreated}-secret`;
      knownSecrets.push({ id: `id-${secretsCreated}`, prefix: secret.slice(0, 11) });
      body = { id: 'some-id', secret };
    }
    if (route.endsWith('/one-time-access-token')) {
      if (tokensFail) response.statusCode = 500;
      body = { token: 'login-token' };
    }
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((listening) => pocketId.listen(0, '127.0.0.1', listening));
});

afterEach(() => {
  pocketId.close();
  rmSync(checkout, { recursive: true, force: true });
});

const envFile = () => join(checkout, '.env.development.local');

async function seed() {
  const logFile = join(checkout, 'seed.log');
  const child = Bun.spawn(['sh', SCRIPT], {
    env: {
      PATH: process.env.PATH,
      no_proxy: '127.0.0.1',
      POCKET_ID_URL: `http://127.0.0.1:${(pocketId.address() as AddressInfo).port}`,
      POCKET_ID_API_KEY: 'key',
      APP_CALLBACK_URL: 'http://localhost:3000/api/auth/callback',
      OUTPUT_ENV_FILE: envFile(),
      OUTPUT_LOGINS_FILE: join(checkout, 'data', 'dev-oidc-logins.txt'),
    },
    stderr: Bun.file(logFile),
  });
  return { exitCode: await child.exited, log: readFileSync(logFile, 'utf8') };
}

const savedSecret = () =>
  /^OIDC_CLIENT_SECRET=(.*)$/m.exec(readFileSync(envFile(), 'utf8'))?.[1];

// The script runs in a Linux container, and stat takes other options on macOS.
describe.skipIf(process.platform !== 'linux')('seed-pocketid.sh', () => {
  test('leaves the env file untouched when it runs again', async () => {
    expect((await seed()).exitCode).toBe(0);
    utimesSync(envFile(), 1000, 1000);
    expect((await seed()).exitCode).toBe(0);
    expect(statSync(envFile()).mtimeMs).toBe(1_000_000);
    expect(savedSecret()).toBe('pid_cs_1-secret');
    expect(secretsCreated).toBe(1);
    expect(readFileSync(join(checkout, 'data', 'dev-oidc-logins.txt'), 'utf8')).toContain('/lc/login-token');
  });

  test('creates a new secret when the client exists but its secret was never saved', async () => {
    clientExists = true;
    expect((await seed()).exitCode).toBe(0);
    expect(savedSecret()).toBe('pid_cs_1-secret');
  });

  test('replaces a saved secret that Pocket ID no longer knows', async () => {
    expect((await seed()).exitCode).toBe(0);
    knownSecrets = [{ id: 'else', prefix: 'pid_cs_else' }];
    expect((await seed()).exitCode).toBe(0);
    expect(savedSecret()).toBe('pid_cs_2-secret');
  });

  test('deletes only the oldest secret when Pocket ID keeps no more', async () => {
    clientExists = true;
    knownSecrets = Array.from({ length: 20 }, (_, i) => ({ id: `old-${i}`, prefix: `pid_cs_old${i}` }));
    expect((await seed()).exitCode).toBe(0);
    expect(savedSecret()).toBe('pid_cs_1-secret');
    expect(knownSecrets.map(({ id }) => id)).toEqual([...Array.from({ length: 19 }, (_, i) => `old-${i + 1}`), 'id-1']);
  });

  test('reports a refused request, and the next run completes', async () => {
    tokensFail = true;
    const failed = await seed();
    expect(failed.exitCode).not.toBe(0);
    expect(failed.log).toContain('500');
    tokensFail = false;
    expect((await seed()).exitCode).toBe(0);
    expect(savedSecret()).toBe('pid_cs_1-secret');
  });
});
