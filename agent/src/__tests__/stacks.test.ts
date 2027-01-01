import { describe, expect, test, mock, spyOn, beforeAll, beforeEach, afterEach } from 'bun:test';
import {
  handleStackDeploy,
  handleStackUpdate,
  handleStackTeardown,
  handleStackRestart,
  handleStackStart,
  handleStackStop,
  handleStackStatus,
  handleStackInventory,
  handleGetStackCompose,
  parseContainerNames,
} from '../routes/stacks';
import { DRAIN_GRACE_MS, KILL_GRACE_MS, type SpawnFn } from '../lib/compose-run';
import { zAgentRouteErrorBody, zAgentStackComposeResponse, zAgentStackInventoryResponse, zAgentStackResponse } from '../types';
import { COPY_REFUSED, IMAGE_BUILD_REFUSED } from '../types/protocol';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, existsSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControlledProcess, finishedProcess, withComposeReads } from '../lib/test/fake-process';
import { readContractBody } from '../lib/test/read-contract-body';

beforeAll(() => {
  console.error = mock(() => {});
});

/** How long a run waits for each read before it changes anything. */
const READ_TIMEOUT_MS = 15_000;
const TEST_STACKS_DIR = join(import.meta.dir, '../../.test-stacks');

const PLEX_COMPOSE = 'services:\n  plex:\n    image: plexinc/pms-docker';
const GRAFANA_COMPOSE = 'services:\n  grafana:\n    image: grafana/grafana';
const PLEX_COMPOSE_SHA256 = 'c191db0ef6f528390f0899b973e05fdf5f7e7dc90aa51ab7a7c3fbdc20667864';
const GRAFANA_COMPOSE_SHA256 = '77bad98ad96af38677bd5cf4bf7d2a55f7218b16308065f5ad1542db418b1778';

const emptyStream = () => new ReadableStream({ start(c) { c.close(); } });

const successSpawn = mock(() => ({
  exited: Promise.resolve(0),
  stdout: emptyStream(),
  stderr: emptyStream(),
}));

beforeEach(() => {
  successSpawn.mockClear();
  mkdirSync(TEST_STACKS_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_STACKS_DIR, { recursive: true, force: true });
});

describe('handleStackDeploy', () => {
  test('returns 400 for invalid JSON body', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });

  test('rejects null JSON body', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(null),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = (await response.json()) as { error: string; code: string };
    expect(result.error).toBe('Request body must be a JSON object');
    expect(result.code).toBe('invalid_request_body');
  });

  test('writes compose file and .env to stack directory', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: emptyStream(),
      stderr: emptyStream(),
    }));

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: plexinc/pms-docker',
      envContent: 'PLEX_CLAIM=claim-abc123',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await readContractBody(response, zAgentStackResponse);

    expect(response.status).toBe(200);
    expect(result.status).toBe('success');

    const composePath = join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml');
    expect(existsSync(composePath)).toBe(true);
    expect(readFileSync(composePath, 'utf-8')).toBe(body.composeContent);

    const envPath = join(TEST_STACKS_DIR, 'plex', '.env');
    expect(existsSync(envPath)).toBe(true);
    expect(readFileSync(envPath, 'utf-8')).toBe(body.envContent);

    expect(statSync(composePath).mode & 0o777).toBe(0o644);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: ['docker', 'compose', '-f', composePath, 'up', '-d', '--no-build', '--remove-orphans'],
        cwd: join(TEST_STACKS_DIR, 'plex'),
        env: expect.objectContaining({ COMPOSE_PROJECT_NAME: 'plex' }),
      })
    );
  });

  test('tightens permissions on pre-existing files when overwriting', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'plex');
    mkdirSync(stackDir, { recursive: true });
    const composePath = join(stackDir, 'docker-compose.yml');
    const envPath = join(stackDir, '.env');
    // Simulate files written before mode enforcement: world-readable .env.
    writeFileSync(composePath, 'old', { mode: 0o666 });
    writeFileSync(envPath, 'old', { mode: 0o666 });

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stack: 'plex',
        composeContent: 'services:\n  plex:\n    image: plexinc/pms-docker',
        envContent: 'PLEX_CLAIM=claim-abc123',
      }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);

    expect(statSync(composePath).mode & 0o777).toBe(0o644);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });

  test('returns 400 for missing stack name', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ composeContent: 'services: {}' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('returns 500 when docker compose fails', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(1),
      stdout: emptyStream(),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('Error: image not found'));
          controller.close();
        },
      }),
    }));

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: invalid',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, mockSpawn as any);
    expect(response.status).toBe(500);
    expect((await readContractBody(response, zAgentStackResponse)).status).toBe('failed');
  });
});

describe('handleStackDeploy: type validation', () => {
  test('returns 400 when stack is not a string', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 123, composeContent: 'services: {}' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toContain('must be strings');
  });

  test('returns 400 when envContent is not a string', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex', composeContent: 'services: {}', envContent: 42 }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toContain('envContent must be a string');
  });

  test('returns 400 when forceRecreate is not a boolean', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex', composeContent: 'services: {}', forceRecreate: 'yes' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toContain('forceRecreate must be a boolean');
  });
});

describe('handleStackDeploy: payload size limits', () => {
  test('returns 413 for oversized composeContent', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex', composeContent: 'x'.repeat(1_048_577) }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(413);
    const result = await response.json();
    expect(result.error).toBe('composeContent too large');
  });

  test('returns 413 for oversized envContent', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex', composeContent: 'services: {}', envContent: 'x'.repeat(65_537) }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(413);
    const result = await response.json();
    expect(result.error).toBe('envContent too large');
  });
});

describe('handleStackDeploy: path containment', () => {
  test('rejects stack names with path traversal', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: '../../etc', composeContent: 'services: {}' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('rejects stack names with dots', async () => {
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: '.hidden', composeContent: 'services: {}' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('accepts a valid stack when stacksDir has a trailing slash', async () => {
    // resolve()/relative() normalizes trailing slashes, so a trailing slash
    // on stacksDir must not produce a false "Invalid stack path" 400.
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'mystack', composeContent: 'services: {}' }),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR + '/', successSpawn as any);
    expect(response.status).toBe(200);
  });
});

describe('handleStackDeploy: file write failure', () => {
  test('returns 500 when writing stack files fails', async () => {
    // Create a file where the stack directory should be, so mkdirSync fails
    await Bun.write(join(TEST_STACKS_DIR, 'plex'), 'not a directory');

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: nginx',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to write stack files');
  });
});

describe('handleStackDeploy: subprocess timeout', () => {
  test('returns 500 with timeout message when subprocess exceeds deadline', async () => {
    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const body = {
      stack: 'slow',
      composeContent: 'services:\n  slow:\n    image: nginx',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, withComposeReads(hangingSpawn) as any, 10);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out');
  });

  test('reports the actual COMPOSE_TIMEOUT_MS default when timeoutMs is not overridden', async () => {
    const capturedDelays: number[] = [];
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, delay: number) => {
      capturedDelays.push(delay);
      cb();
      return 1;
    }) as unknown as typeof setTimeout);

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const body = {
      stack: 'slow',
      composeContent: 'services:\n  slow:\n    image: nginx',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    try {
      const response = await handleStackDeploy(request, TEST_STACKS_DIR, withComposeReads(hangingSpawn) as any);
      const result = await response.json();

      expect(capturedDelays.filter((delay) => ![KILL_GRACE_MS, READ_TIMEOUT_MS].includes(delay))).toEqual([300_000]);
      expect(response.status).toBe(500);
      expect(result.stderr).toContain('timed out after 300s');
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});

describe('handleStackDeploy: spawn failure', () => {
  test('returns 500 with detail when spawn throws', async () => {
    const throwSpawn = mock(() => { throw new Error('docker: not found'); });

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: nginx',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, throwSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
    expect(result.error).toContain('docker: not found');
  });
});

const streamOf = (text: string) =>
  new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });

describe('handleStackUpdate', () => {
  test('writes files then pulls with --ignore-buildable before running up -d --remove-orphans', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: emptyStream(),
      stderr: emptyStream(),
    }));

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: plexinc/pms-docker',
      envContent: 'PLEX_CLAIM=claim-abc123',
    };

    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.status).toBe('success');

    const composePath = join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml');
    expect(existsSync(composePath)).toBe(true);
    expect(readFileSync(composePath, 'utf-8')).toBe(body.composeContent);

    const envPath = join(TEST_STACKS_DIR, 'plex', '.env');
    expect(existsSync(envPath)).toBe(true);
    expect(readFileSync(envPath, 'utf-8')).toBe(body.envContent);

    const stackDir = join(TEST_STACKS_DIR, 'plex');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    expect((mockSpawn.mock.calls[0] as any)[0]).toEqual(
      expect.objectContaining({
        cmd: ['docker', 'compose', '-f', composePath, 'pull', '--ignore-buildable'],
        cwd: stackDir,
        env: expect.objectContaining({ COMPOSE_PROJECT_NAME: 'plex' }),
      })
    );
    expect((mockSpawn.mock.calls[1] as any)[0]).toEqual(
      expect.objectContaining({
        cmd: ['docker', 'compose', '-f', composePath, 'up', '-d', '--no-build', '--remove-orphans'],
        cwd: stackDir,
        env: expect.objectContaining({ COMPOSE_PROJECT_NAME: 'plex' }),
      })
    );
  });

  test('ignores forceRecreate entirely: up never receives --force-recreate', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: emptyStream(),
      stderr: emptyStream(),
    }));

    const body = {
      stack: 'plex',
      composeContent: 'services:\n  plex:\n    image: nginx',
      forceRecreate: true,
    };

    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    expect(response.status).toBe(200);
    expect(mockSpawn).toHaveBeenCalledTimes(2);
    const upCall = (mockSpawn.mock.calls[1] as any)[0] as { cmd: string[] };
    expect(upCall.cmd).toEqual(['docker', 'compose', '-f', join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'up', '-d', '--no-build', '--remove-orphans']);
  });

  test('pull failure returns failed response with pull stderr and never spawns up', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(1),
      stdout: emptyStream(),
      stderr: streamOf('Error: pull access denied for private-image'),
    }));

    const body = { stack: 'plex', composeContent: 'services:\n  plex:\n    image: private-image' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('pull access denied');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  test('pull success followed by up failure returns failed with combined pull and up output', async () => {
    let call = 0;
    const mockSpawn = mock(() => {
      call += 1;
      if (call === 1) {
        return {
          exited: Promise.resolve(0),
          stdout: streamOf('pulled nginx\n'),
          stderr: emptyStream(),
        };
      }
      return {
        exited: Promise.resolve(1),
        stdout: emptyStream(),
        stderr: streamOf('Error: port already in use'),
      };
    });

    const body = { stack: 'plex', composeContent: 'services:\n  plex:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stdout).toContain('pulled nginx');
    expect(result.stderr).toContain('port already in use');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  test('full success concatenates pull and up stdout', async () => {
    let call = 0;
    const mockSpawn = mock(() => {
      call += 1;
      const text = call === 1 ? 'pulling nginx...\n' : 'starting nginx...\n';
      return {
        exited: Promise.resolve(0),
        stdout: streamOf(text),
        stderr: emptyStream(),
      };
    });

    const body = { stack: 'plex', composeContent: 'services:\n  plex:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.status).toBe('success');
    expect(result.stdout).toBe('pulling nginx...\nstarting nginx...\n');
  });

  describe('images that did not come from a registry', () => {
    const BUILT = { Identity: { Build: [{ Ref: 'x' }] } };
    const PULLED = { Identity: { Pull: [{ Repository: 'docker.io/library/nginx' }] } };
    const PUSHED_AS_BACKUP = { Identity: { ...BUILT.Identity, Pull: [{ Repository: 'reg.lan/backup' }] } };
    const images = {
      'homemade:latest': BUILT,
      'nginx:own': PUSHED_AS_BACKUP,
      'reg.lan:5000/backup:1': PUSHED_AS_BACKUP,
      'mycopy': PULLED,
      'nginx:1': PULLED,
      'older-store:1': { RepoDigests: [] },
      'older-store-pulled:1': { RepoDigests: ['older-store-pulled@sha256:1'] },
      'moved-tag:1': { RepoDigests: [], Descriptor: {} },
      'unknown-origin:1': {},
      'built-by-compose:1': BUILT,
      'app-buildOnly': BUILT,
      'app-withBuild': BUILT,
    };

    async function update(services: Record<string, object>) {
      const cmds: string[] = [];
      const spawn = (opts: { cmd: string[] }) => {
        cmds.push(opts.cmd.slice(4).join(' '));
        return { exited: Promise.resolve(0), stdout: streamOf(`ran ${opts.cmd[4]}\n`), stderr: emptyStream() };
      };
      const request = new Request('http://localhost/stacks/update', {
        method: 'POST',
        body: JSON.stringify({ stack: 'mixed', composeContent: 'services: {}' }),
      });
      const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(spawn, { services, images }) as unknown as typeof Bun.spawn);
      return { status: response.status, body: zAgentStackResponse.parse(await response.json()), cmds };
    }

    test('are left out of the pull, and the deploy log says so once per image', async () => {
      const result = await update({
        mine: { image: 'homemade:latest', environment: { TOKEN: 'hunter2' } },
        mineToo: { image: 'homemade:latest', pull_policy: 'never' },
        pushedElsewhere: { image: 'nginx:own' },
        pushedAs: { image: 'reg.lan:5000/backup:1' },
        copy: { image: 'mycopy' },
        web: { image: 'nginx:1' },
        old: { image: 'older-store:1' },
        oldPulled: { image: 'older-store-pulled:1' },
        movedTag: { image: 'moved-tag:1' },
        unknownOrigin: { image: 'unknown-origin:1' },
        notHereYet: { image: 'redis:7' },
        withBuild: { image: 'built-by-compose:1', build: {} },
        buildOnly: { build: {} },
      });

      expect(result).toEqual({
        status: 200,
        body: {
          status: 'success',
          stdout: 'Skipped homemade:latest: it did not come from a registry.\nSkipped nginx:own: it did not come from a registry.\nSkipped older-store:1: it did not come from a registry.\nran pull\nran up\n',
          stderr: '',
        },
        cmds: ['pull --ignore-buildable -- pushedAs copy web oldPulled movedTag unknownOrigin notHereYet', 'up -d --no-build --remove-orphans'],
      });
    });

    test('run no pull at all when nothing else is left', async () => {
      const { body, cmds } = await update({ mine: { image: 'homemade:latest' }, withBuild: { build: {} } });

      expect(cmds).toEqual(['up -d --no-build --remove-orphans']);
      expect(body.stdout).toBe('Skipped homemade:latest: it did not come from a registry.\nran up\n');
    });

    test('change nothing for a stack that uses none', async () => {
      const { body, cmds } = await update({ web: { image: 'nginx:1' }, old: { image: 'older-store-pulled:1' } });

      expect(cmds[0]).toBe('pull --ignore-buildable');
      expect(body.stdout).toBe('ran pull\nran up\n');
    });
  });

  test('returns 400 for invalid JSON body', async () => {
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });

  test('rejects invalid stack names', async () => {
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'bad name!', composeContent: 'services: {}' }),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    expect(successSpawn).not.toHaveBeenCalled();
  });

  test('rejects stack names with path traversal', async () => {
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: '../../etc', composeContent: 'services: {}' }),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    expect(successSpawn).not.toHaveBeenCalled();
  });
});

describe('handleStackUpdate: subprocess timeout', () => {
  let capturedDelays: number[] = [];
  let setTimeoutSpy: ReturnType<typeof spyOn<typeof globalThis, 'setTimeout'>>;

  const spyFiringDelays = (shouldFire: (delay: number) => boolean) =>
    spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, delay: number) => {
      capturedDelays.push(delay);
      if (shouldFire(delay)) cb();
      return 1;
    }) as unknown as typeof setTimeout);

  beforeEach(() => {
    capturedDelays = [];
  });

  afterEach(() => {
    setTimeoutSpy.mockRestore();
  });

  test('pull timeout uses PULL_TIMEOUT_MS by default and reports it in seconds; up never spawned', async () => {
    setTimeoutSpy = spyFiringDelays(() => true);

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const body = { stack: 'slow', composeContent: 'services:\n  slow:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(hangingSpawn) as any);
    const result = await response.json();

    expect(capturedDelays.filter((delay) => delay !== KILL_GRACE_MS && delay !== READ_TIMEOUT_MS)).toEqual([600_000]);
    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out after 600s');
    expect(hangingSpawn).toHaveBeenCalledTimes(1);
  });

  test('up timeout after a successful pull reports COMPOSE_TIMEOUT_MS and keeps pull output', async () => {
    setTimeoutSpy = spyFiringDelays((delay) => delay === 300_000);

    let call = 0;
    let resolveUpExited: (code: number) => void;
    const mockSpawn = mock(() => {
      call += 1;
      if (call === 1) {
        return {
          exited: Promise.resolve(0),
          stdout: streamOf('pulled nginx\n'),
          stderr: emptyStream(),
        };
      }
      return {
        exited: new Promise<number>((resolve) => { resolveUpExited = resolve; }),
        stdout: emptyStream(),
        stderr: emptyStream(),
        kill: mock(() => { resolveUpExited(137); }),
      };
    });

    const body = { stack: 'slow', composeContent: 'services:\n  slow:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    const result = await response.json();

    expect(capturedDelays.filter((delay) => delay !== KILL_GRACE_MS && delay !== READ_TIMEOUT_MS)).toEqual([600_000, 300_000]);
    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out after 300s');
    expect(result.stdout).toContain('pulled nginx');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });
});

describe('handleStackUpdate: file write failure', () => {
  test('returns 500 when writing stack files fails', async () => {
    await Bun.write(join(TEST_STACKS_DIR, 'plex'), 'not a directory');

    const body = { stack: 'plex', composeContent: 'services:\n  plex:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to write stack files');
    expect(successSpawn).not.toHaveBeenCalled();
  });
});

describe('handleStackUpdate: spawn failure', () => {
  const updateRequest = () =>
    new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex', composeContent: 'services:\n  plex:\n    image: nginx' }),
    });

  test('returns 500 with detail when the pull spawn throws', async () => {
    const throwSpawn = mock(() => { throw new Error('docker: not found'); });

    const response = await handleStackUpdate(updateRequest(), TEST_STACKS_DIR, withComposeReads(throwSpawn) as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
    expect(result.error).toContain('docker: not found');
    expect(throwSpawn).toHaveBeenCalledTimes(1);
  });

  test('returns 500 with detail when the up spawn throws after a successful pull', async () => {
    let call = 0;
    const mockSpawn = mock(() => {
      call += 1;
      if (call === 1) {
        return {
          exited: Promise.resolve(0),
          stdout: streamOf('pulled nginx\n'),
          stderr: emptyStream(),
        };
      }
      throw new Error('docker daemon gone');
    });

    const response = await handleStackUpdate(updateRequest(), TEST_STACKS_DIR, withComposeReads(mockSpawn) as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
    expect(result.error).toContain('docker daemon gone');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });
});

describe('handleStackUpdate: without envContent', () => {
  test('removes a pre-existing .env when envContent is absent', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'nginx');
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(join(stackDir, '.env'), 'STALE_SECRET=old');

    const body = { stack: 'nginx', composeContent: 'services:\n  nginx:\n    image: nginx' };
    const request = new Request('http://localhost/stacks/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackUpdate(request, TEST_STACKS_DIR, successSpawn as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.status).toBe('success');
    expect(existsSync(join(stackDir, '.env'))).toBe(false);
  });
});

describe("the user's own .env file", () => {
  const OWN = 'TZ=Europe/Berlin\n# mine\n';
  const SENT_BEFORE = "TZ='UTC'";
  const sha256 = (content: string) => createHash('sha256').update(content).digest('hex');
  const stackDir = join(TEST_STACKS_DIR, 'plex');
  const envPath = join(stackDir, '.env');
  const composePath = join(stackDir, 'docker-compose.yml');

  beforeEach(() => {
    mkdirSync(stackDir, { recursive: true });
    writeFileSync(composePath, GRAFANA_COMPOSE);
  });

  for (const [route, handle] of [['deploy', handleStackDeploy], ['update', handleStackUpdate]] as const) {
    async function send(body: object, headers: Record<string, string> = {}): Promise<Response> {
      const request = new Request(`http://localhost/stacks/${route}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ stack: 'plex', composeContent: PLEX_COMPOSE, ...body }),
      });
      return await handle(request, TEST_STACKS_DIR, successSpawn as unknown as SpawnFn);
    }

    test.each([
      ['there are no variables', ''],
      ['every variable is empty', "TZ=''"],
    ])(`${route} leaves it as it is when %s`, async (_when, envContent) => {
      writeFileSync(envPath, OWN, { mode: 0o640 });
      const response = await send({ envContent, envFileCheck: { sentHashes: [sha256(SENT_BEFORE)], hasValues: false } });

      expect(response.status).toBe(200);
      expect(readFileSync(envPath, 'utf-8')).toBe(OWN);
      expect(statSync(envPath).mode & 0o777).toBe(0o640);
      expect(readFileSync(composePath, 'utf-8')).toBe(PLEX_COMPOSE);
    });

    test.each([[{}], [{ Accept: 'text/event-stream' }]])(`${route} with values changes no file and starts nothing (headers %j)`, async (headers) => {
      writeFileSync(envPath, OWN);
      const response = await send(
        { envContent: "TZ='UTC'", forceRecreate: true, envFileCheck: { sentHashes: [sha256("TZ='UTC'")], hasValues: true } },
        headers,
      );

      expect(response.status).toBe(409);
      expect((await readContractBody(response, zAgentRouteErrorBody)).code).toBe('foreign_env_file');
      expect(successSpawn).not.toHaveBeenCalled();
      expect(readFileSync(envPath, 'utf-8')).toBe(OWN);
      expect(readFileSync(composePath, 'utf-8')).toBe(GRAFANA_COMPOSE);
    });

    test.each([
      ['with values changes no file', "TZ='UTC'", true, 409, GRAFANA_COMPOSE],
      ['without values changes only the compose file', '', false, 200, PLEX_COMPOSE],
    ])(`${route} %s when .env links to a file the agent cannot see`, async (_what, envContent, hasValues, status, compose) => {
      const target = join(TEST_STACKS_DIR, 'only-on-the-host.env');
      symlinkSync(target, envPath);
      const response = await send({ envContent, envFileCheck: { sentHashes: [], hasValues } });

      expect(response.status).toBe(status);
      expect(readlinkSync(envPath)).toBe(target);
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(composePath, 'utf-8')).toBe(compose);
    });

    test.each([
      ['with', true, 409, 'foreign_env_file'],
      ['without', false, 500, 'stack_write_failed'],
    ] as const)(`${route} %s values changes nothing when the agent cannot read .env`, async (_with, hasValues, status, code) => {
      // Tests can run as root, which can read every file, so a folder stands in for a file without read permission.
      mkdirSync(envPath);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const response = await send({ envContent: hasValues ? "TZ='UTC'" : '', forceRecreate: true, envFileCheck: { sentHashes: [], hasValues } });
      errorSpy.mockRestore();

      expect(response.status).toBe(status);
      expect((await readContractBody(response, zAgentRouteErrorBody)).code).toBe(code);
      expect(successSpawn).not.toHaveBeenCalled();
      expect(statSync(envPath).isDirectory()).toBe(true);
      expect(readFileSync(composePath, 'utf-8')).toBe(GRAFANA_COMPOSE);
    });

    test(`${route} without values keeps an .env that links to a file the agent can read`, async () => {
      const target = join(TEST_STACKS_DIR, 'shared.env');
      writeFileSync(target, OWN);
      symlinkSync(target, envPath);
      const response = await send({ envContent: '', envFileCheck: { sentHashes: [], hasValues: false } });

      expect(response.status).toBe(200);
      expect(readlinkSync(envPath)).toBe(target);
      expect(readFileSync(target, 'utf-8')).toBe(OWN);
    });

    test.each([
      ['replaces', "TZ='Asia/Tokyo'", true, "TZ='Asia/Tokyo'"],
      ['empties the values in', "TZ=''", false, "TZ=''"],
      ['deletes', '', false, null],
    ])(`${route} %s a file the manager sent earlier`, async (_what, envContent, hasValues, expected) => {
      writeFileSync(envPath, SENT_BEFORE);
      const response = await send({ envContent, envFileCheck: { sentHashes: [sha256('older'), sha256(SENT_BEFORE)], hasValues } });

      expect(response.status).toBe(200);
      expect(existsSync(envPath) ? readFileSync(envPath, 'utf-8') : null).toBe(expected);
    });

    test(`${route} writes the file when there is none`, async () => {
      const response = await send({ envContent: "TZ='UTC'", envFileCheck: { sentHashes: [], hasValues: true } });
      expect(response.status).toBe(200);
      expect(readFileSync(envPath, 'utf-8')).toBe("TZ='UTC'");
    });

    test(`${route} from an older manager, which sends no check, replaces any file`, async () => {
      writeFileSync(envPath, OWN);
      const response = await send({ envContent: "TZ='UTC'" });
      expect(response.status).toBe(200);
      expect(readFileSync(envPath, 'utf-8')).toBe("TZ='UTC'");
    });
  }
});

describe("a variable named like one of the agent's own", () => {
  const originalHostname = process.env.HOSTNAME;

  beforeEach(() => {
    process.env.HOSTNAME = 'agent-host';
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    writeFileSync(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');
    writeFileSync(join(TEST_STACKS_DIR, 'plex', '.env'), "HOSTNAME='mine'");
  });

  afterEach(() => {
    if (originalHostname === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = originalHostname;
  });

  const files = { stack: 'plex', composeContent: 'services:\n  a:\n    container_name: a', envContent: "HOSTNAME='mine'" };
  const post = (body: unknown) => new Request('http://localhost/stacks', { method: 'POST', body: JSON.stringify(body) });
  const control = { stack: 'plex', scope: 'stack' };

  test.each<[string, number, (spawn: SpawnFn) => Promise<Response>]>([
    ['deploy', 3, (spawn) => handleStackDeploy(post(files), TEST_STACKS_DIR, spawn)],
    ['deploy with force recreate', 5, (spawn) => handleStackDeploy(post({ ...files, forceRecreate: true }), TEST_STACKS_DIR, spawn)],
    ['update', 5, (spawn) => handleStackUpdate(post(files), TEST_STACKS_DIR, spawn)],
    ['teardown', 1, (spawn) => handleStackTeardown(post({ stack: 'plex' }), TEST_STACKS_DIR, spawn)],
    ['restart', 1, (spawn) => handleStackRestart(post(control), TEST_STACKS_DIR, spawn)],
    ['start', 3, (spawn) => handleStackStart(post(control), TEST_STACKS_DIR, spawn)],
    ['stop', 1, (spawn) => handleStackStop(post(control), TEST_STACKS_DIR, spawn)],
    ['status', 1, (spawn) => handleStackStatus(TEST_STACKS_DIR, spawn)],
  ])("%s does not pass the agent's value to docker", async (_action, commands, run) => {
    const envs: Record<string, string>[] = [];
    const spawn = mock((options: { env: Record<string, string> }) => {
      envs.push(options.env);
      return { exited: Promise.resolve(0), stdout: emptyStream(), stderr: emptyStream() };
    });
    expect((await run(spawn as unknown as SpawnFn)).status).toBe(200);
    expect(envs).toHaveLength(commands);
    expect(envs.filter((env) => 'HOSTNAME' in env)).toEqual([]);
  });

  test('is not judged by the value of the agent when the app looks for an image to build', async () => {
    const seen: [string, boolean][] = [];
    const services = { shop: { image: 'mine/shop:1', build: {} } };
    const images: Record<string, object> = {};
    const answer = withComposeReads((options: { cmd: string[] }) => {
      if (options.cmd.includes('pull')) images['mine/shop:1'] = {};
      return finishedProcess();
    }, { services, images });
    const spawn = (options: { cmd: string[]; env: Record<string, string> }) => {
      seen.push([options.cmd.find((part) => ['config', 'inspect', 'pull', 'up'].includes(part)) ?? '', 'HOSTNAME' in options.env]);
      return answer(options);
    };

    const response = await handleStackDeploy(post(files), TEST_STACKS_DIR, spawn as unknown as SpawnFn);

    expect(response.status).toBe(200);
    expect(seen).toEqual([['config', false], ['config', false], ['inspect', false], ['pull', false], ['inspect', false], ['up', false]]);
  });
});

describe('handleStackTeardown', () => {
  test('returns 400 for invalid JSON body', async () => {
    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });

  test('returns 400 for missing stack name', async () => {
    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('returns 404 for nonexistent stack', async () => {
    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'nonexistent' }),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(404);
  });

  test('runs docker compose down for existing stack', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');

    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex' }),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.status).toBe('success');

    expect(successSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: ['docker', 'compose', '-f', join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'down'],
        cwd: join(TEST_STACKS_DIR, 'plex'),
        env: expect.objectContaining({ COMPOSE_PROJECT_NAME: 'plex' }),
      })
    );
  });

  test('returns 500 when docker compose down fails', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');

    const failSpawn = mock(() => ({
      exited: Promise.resolve(1),
      stdout: emptyStream(),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('Error: compose down failed'));
          controller.close();
        },
      }),
    }));

    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex' }),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, failSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(1);
  });
});

describe('handleStackTeardown: path containment', () => {
  test('accepts a valid stack when stacksDir has a trailing slash', async () => {
    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'mystack' }),
    });

    // Stack does not exist — expect 404 rather than a false 400 from path check.
    const response = await handleStackTeardown(request, TEST_STACKS_DIR + '/', successSpawn as any);
    expect(response.status).toBe(404);
  });
});

describe('handleStackTeardown: subprocess timeout', () => {
  test('returns 500 with timeout message when subprocess exceeds deadline', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex' }),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, hangingSpawn as any, 10);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out');
  });
});

describe('handleStackTeardown: spawn failure', () => {
  test('returns 500 with detail when spawn throws', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');

    const throwSpawn = mock(() => { throw new Error('ENOENT'); });

    const request = new Request('http://localhost/stacks/teardown', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'plex' }),
    });

    const response = await handleStackTeardown(request, TEST_STACKS_DIR, throwSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
  });
});

describe('handleStackRestart', () => {
  test('returns 400 for invalid JSON body', async () => {
    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });

  test('returns 400 for missing stack name', async () => {
    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('returns 404 for nonexistent stack', async () => {
    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'nonexistent', scope: 'stack' }),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(404);
  });

  test('runs docker compose restart for existing stack', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.status).toBe('success');

    expect(successSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        cmd: ['docker', 'compose', '-f', join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'restart'],
        cwd: join(TEST_STACKS_DIR, 'traefik'),
        env: expect.objectContaining({ COMPOSE_PROJECT_NAME: 'traefik' }),
      })
    );
  });

  test('returns 500 when docker compose restart fails', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    const failSpawn = mock(() => ({
      exited: Promise.resolve(1),
      stdout: emptyStream(),
      stderr: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('Error: compose restart failed'));
          controller.close();
        },
      }),
    }));

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, failSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.status).toBe('failed');
    expect(result.exitCode).toBe(1);
  });

  test('appends service name when scope is service', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service', service: 'web' }),
    });
    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('restart');
    expect(cmd).toContain('web');
  });

  test('runs on whole stack when scope is stack', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'stack' }),
    });
    const response = await handleStackRestart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('restart');
    expect(cmd).not.toContain('web');
  });
});

describe('handleStackRestart: path containment', () => {
  test('accepts a valid stack when stacksDir has a trailing slash', async () => {
    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'mystack', scope: 'stack' }),
    });

    // Stack does not exist — expect 404 rather than a false 400 from path check.
    const response = await handleStackRestart(request, TEST_STACKS_DIR + '/', successSpawn as any);
    expect(response.status).toBe(404);
  });
});

describe('handleStackRestart: subprocess timeout', () => {
  test('returns 500 with timeout message when subprocess exceeds deadline', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, hangingSpawn as any, 10);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out');
  });
});

describe('handleStackRestart: spawn failure', () => {
  test('returns 500 with detail when spawn throws', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    const throwSpawn = mock(() => { throw new Error('EACCES'); });

    const request = new Request('http://localhost/stacks/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackRestart(request, TEST_STACKS_DIR, throwSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
  });
});

describe('handleStackDeploy: without envContent', () => {
  test('deploys stack without creating .env file when envContent is absent', async () => {
    const mockSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: emptyStream(),
      stderr: emptyStream(),
    }));

    const body = {
      stack: 'nginx',
      composeContent: 'services:\n  nginx:\n    image: nginx',
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, mockSpawn as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.status).toBe('success');

    const composePath = join(TEST_STACKS_DIR, 'nginx', 'docker-compose.yml');
    expect(existsSync(composePath)).toBe(true);

    const envPath = join(TEST_STACKS_DIR, 'nginx', '.env');
    expect(existsSync(envPath)).toBe(false);
  });
});

describe('handleStackStatus', () => {
  test('returns stack with container details', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), 'services: {}');

    const containers = [{ Name: 'plex-app-1', State: 'running', Service: 'app' }];
    const statusSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(containers)));
          controller.close();
        },
      }),
      stderr: emptyStream(),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, statusSpawn as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('plex');
    expect(result.stacks[0].containers).toEqual(containers);
  });

  test('returns empty array for nonexistent stacks directory', async () => {
    rmSync(TEST_STACKS_DIR, { recursive: true, force: true });

    const response = await handleStackStatus(TEST_STACKS_DIR, successSpawn as any);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.stacks).toEqual([]);
  });

  test('skips directories without docker-compose.yml', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'no-compose'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'has-compose'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'has-compose', 'docker-compose.yml'), 'services: {}');

    const response = await handleStackStatus(TEST_STACKS_DIR, successSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('has-compose');
  });

  test('parses NDJSON output from docker compose ps', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'multi'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'multi', 'docker-compose.yml'), 'services: {}');

    const container1 = { Name: 'multi-web-1', State: 'running', Service: 'web' };
    const container2 = { Name: 'multi-db-1', State: 'running', Service: 'db' };
    const ndjson = JSON.stringify(container1) + '\n' + JSON.stringify(container2);

    const ndjsonSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ndjson));
          controller.close();
        },
      }),
      stderr: emptyStream(),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, ndjsonSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].containers).toEqual([container1, container2]);
  });

  test('returns empty containers when docker compose ps fails', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'broken'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'broken', 'docker-compose.yml'), 'services: {}');

    const failSpawn = mock(() => ({
      exited: Promise.resolve(1),
      stdout: emptyStream(),
      stderr: emptyStream(),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, failSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('broken');
    expect(result.stacks[0].containers).toEqual([]);
    expect(result.hasErrors).toBe(true);
  });

  test('sets hasErrors when any stack has an error', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'good'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'good', 'docker-compose.yml'), 'services: {}');
    mkdirSync(join(TEST_STACKS_DIR, 'bad'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'bad', 'docker-compose.yml'), 'services: {}');

    let callIdx = 0;
    const mixedSpawn = mock(() => {
      callIdx++;
      if (callIdx === 1) {
        return {
          exited: Promise.resolve(0),
          stdout: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[]')); c.close(); } }),
          stderr: emptyStream(),
        };
      }
      return {
        exited: Promise.resolve(1),
        stdout: emptyStream(),
        stderr: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('compose error')); c.close(); } }),
      };
    });

    const response = await handleStackStatus(TEST_STACKS_DIR, mixedSpawn as any);
    const result = await response.json();

    expect(result.hasErrors).toBe(true);
    const errStack = result.stacks.find((s: any) => s.error);
    expect(errStack).toBeDefined();
  });

  test('does not set hasErrors when all stacks succeed', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'ok'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'ok', 'docker-compose.yml'), 'services: {}');

    const okSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[]')); c.close(); } }),
      stderr: emptyStream(),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, okSpawn as any);
    const result = await response.json();

    expect(result.hasErrors).toBeUndefined();
  });

  test('returns error when docker compose ps times out', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'slow'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'slow', 'docker-compose.yml'), 'services: {}');

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, hangingSpawn as any, 10);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('slow');
    expect(result.stacks[0].containers).toEqual([]);
    expect(result.stacks[0].error).toContain('timed out');
    expect(result.hasErrors).toBe(true);
  });

  test('returns error when spawn throws', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'crash'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'crash', 'docker-compose.yml'), 'services: {}');

    const throwSpawn = mock(() => { throw new Error('docker: not found'); });

    const response = await handleStackStatus(TEST_STACKS_DIR, throwSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('crash');
    expect(result.stacks[0].containers).toEqual([]);
    expect(result.stacks[0].error).toContain('docker: not found');
    expect(result.hasErrors).toBe(true);
  });

  test('returns error for completely unparseable output', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'garbled'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'garbled', 'docker-compose.yml'), 'services: {}');

    const garbageSpawn = mock(() => ({
      exited: Promise.resolve(0),
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('not json at all\nstill not json'));
          controller.close();
        },
      }),
      stderr: emptyStream(),
    }));

    const response = await handleStackStatus(TEST_STACKS_DIR, garbageSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('garbled');
    expect(result.stacks[0].error).toBe('Failed to parse status output');
    expect(result.stacks[0].containers).toEqual([]);
    expect(result.hasErrors).toBe(true);
  });

  test('skips directories with invalid names', async () => {
    mkdirSync(join(TEST_STACKS_DIR, '.hidden'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, '.hidden', 'docker-compose.yml'), 'services: {}');
    mkdirSync(join(TEST_STACKS_DIR, 'valid-stack'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'valid-stack', 'docker-compose.yml'), 'services: {}');

    const response = await handleStackStatus(TEST_STACKS_DIR, successSpawn as any);
    const result = await response.json();

    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('valid-stack');
  });

  test('returns 500 when stacks directory is unreadable', async () => {
    // Use a path that exists but isn't a directory (a regular file)
    const filePath = join(TEST_STACKS_DIR, 'not-a-dir');
    await Bun.write(filePath, 'file');

    const response = await handleStackStatus(filePath, successSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to read stacks directory');
  });

  test('runs status checks concurrently', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'a-stack'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'a-stack', 'docker-compose.yml'), 'services: {}');
    mkdirSync(join(TEST_STACKS_DIR, 'b-stack'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'b-stack', 'docker-compose.yml'), 'services: {}');

    const startTimes: number[] = [];
    const delayedSpawn = mock(() => {
      startTimes.push(Date.now());
      return {
        exited: new Promise<number>((r) => setTimeout(() => r(0), 50)),
        stdout: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[]')); c.close(); } }),
        stderr: emptyStream(),
      };
    });

    const start = Date.now();
    const response = await handleStackStatus(TEST_STACKS_DIR, delayedSpawn as any);
    const elapsed = Date.now() - start;
    const result = await response.json();

    expect(result.stacks).toHaveLength(2);
    // If concurrent, both spawns start nearly simultaneously and total time ≈ 50ms
    // If sequential, total time ≈ 100ms
    expect(elapsed).toBeLessThan(90);
  });
});

describe('handleStackInventory', () => {
  test('returns compose hashes for valid stack directories', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'grafana'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), PLEX_COMPOSE);
    await Bun.write(join(TEST_STACKS_DIR, 'grafana', 'docker-compose.yml'), GRAFANA_COMPOSE);

    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await readContractBody(response, zAgentStackInventoryResponse);

    expect(response.status).toBe(200);
    expect(result.stacks).toEqual([
      { name: 'grafana', hasComposeFile: true, composeHash: GRAFANA_COMPOSE_SHA256 },
      { name: 'plex', hasComposeFile: true, composeHash: PLEX_COMPOSE_SHA256 },
    ]);
  });

  test('skips invalid stack directories and directories without compose files', async () => {
    mkdirSync(join(TEST_STACKS_DIR, '.hidden'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'missing-compose'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'valid-stack'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'valid-stack', 'docker-compose.yml'), 'services: {}');

    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await readContractBody(response, zAgentStackInventoryResponse);

    expect(response.status).toBe(200);
    expect(result.stacks.map((stack) => stack.name)).toEqual(['valid-stack']);
  });

  test('returns an empty list when the stacks directory is empty', async () => {
    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await readContractBody(response, zAgentStackInventoryResponse);

    expect(response.status).toBe(200);
    expect(result.stacks).toEqual([]);
  });

  test('reports stack directories whose docker-compose.yml cannot be read without aborting the inventory', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'good'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'good', 'docker-compose.yml'), 'services: {}');
    mkdirSync(join(TEST_STACKS_DIR, 'bad', 'docker-compose.yml'), { recursive: true });

    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await readContractBody(response, zAgentStackInventoryResponse);

    expect(response.status).toBe(200);
    expect(result.stacks).toHaveLength(1);
    expect(result.stacks[0].name).toBe('good');
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0].name).toBe('bad');
    expect(result.errors?.[0].message).toBeTruthy();
  });

  test('reports a compose file whose stat fails rather than skipping it', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'looped'), { recursive: true });
    // A self-referential symlink stats as ELOOP: absent to a stat probe, an error to a read.
    symlinkSync('docker-compose.yml', join(TEST_STACKS_DIR, 'looped', 'docker-compose.yml'));

    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.stacks).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].name).toBe('looped');
  });

  test('omits the errors field when every compose file is readable', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'good'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'good', 'docker-compose.yml'), 'services: {}');

    const response = await handleStackInventory(TEST_STACKS_DIR);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.errors).toBeUndefined();
  });

  test('returns 500 when the stacks directory cannot be read', async () => {
    const filePath = join(TEST_STACKS_DIR, 'not-a-dir');
    await Bun.write(filePath, 'file');

    const response = await handleStackInventory(filePath);
    const result = await response.json();

    expect(response.status).toBe(500);
    expect(result.error).toContain('Failed to read stacks directory');
  });

  test('warns when the configured stacks directory does not exist', async () => {
    const missingDir = join(TEST_STACKS_DIR, 'does-not-exist');
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

    const response = await handleStackInventory(missingDir);
    const result = await response.json();

    expect(response.status).toBe(200);
    expect(result.stacks).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toContain(missingDir);
    expect(String(warnSpy.mock.calls[0][0])).toContain('inventory will be empty');
    warnSpy.mockRestore();
  });

  test('logs directories skipped for failing stack name validation', async () => {
    mkdirSync(join(TEST_STACKS_DIR, '.hidden'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'bad name'), { recursive: true });
    mkdirSync(join(TEST_STACKS_DIR, 'good'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'good', 'docker-compose.yml'), 'services: {}');
    const infoSpy = spyOn(console, 'info').mockImplementation(() => {});

    const response = await handleStackInventory(TEST_STACKS_DIR);

    expect(response.status).toBe(200);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    const logged = String(infoSpy.mock.calls[0][0]);
    expect(logged).toContain('.hidden');
    expect(logged).toContain('bad name');
    infoSpy.mockRestore();
  });

  test('logs stack directories missing a compose file', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'empty-stack'), { recursive: true });
    const infoSpy = spyOn(console, 'info').mockImplementation(() => {});

    const response = await handleStackInventory(TEST_STACKS_DIR);

    expect(response.status).toBe(200);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(String(infoSpy.mock.calls[0][0])).toContain('empty-stack');
    infoSpy.mockRestore();
  });
});

describe('handleGetStackCompose', () => {
  test('returns compose content and hash for an existing stack', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), PLEX_COMPOSE);

    const request = new Request('http://localhost/stacks/compose?stack=plex');
    const response = await handleGetStackCompose(request, TEST_STACKS_DIR);
    const result = await readContractBody(response, zAgentStackComposeResponse);

    expect(response.status).toBe(200);
    expect(result).toEqual({
      stack: 'plex',
      composeContent: PLEX_COMPOSE,
      composeHash: PLEX_COMPOSE_SHA256,
    });
  });

  test('hashes identical compose content the same way as the inventory endpoint', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'plex'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'plex', 'docker-compose.yml'), PLEX_COMPOSE);

    const inventory = await (await handleStackInventory(TEST_STACKS_DIR)).json();
    const compose = await (
      await handleGetStackCompose(new Request('http://localhost/stacks/compose?stack=plex'), TEST_STACKS_DIR)
    ).json();

    expect(compose.composeHash).toBe(PLEX_COMPOSE_SHA256);
    expect(compose.composeHash).toBe(inventory.stacks[0].composeHash);
  });

  test('returns 404 when the stack compose file does not exist', async () => {
    const request = new Request('http://localhost/stacks/compose?stack=missing');
    const response = await handleGetStackCompose(request, TEST_STACKS_DIR);
    const result = await response.json();

    expect(response.status).toBe(404);
    expect(result.error).toContain("Stack 'missing' not found");
  });

  test('returns 400 for an invalid stack name', async () => {
    const request = new Request('http://localhost/stacks/compose?stack=../etc');
    const response = await handleGetStackCompose(request, TEST_STACKS_DIR);
    expect(response.status).toBe(400);
  });

  test('returns 400 when the stack query parameter is missing', async () => {
    const request = new Request('http://localhost/stacks/compose');
    const response = await handleGetStackCompose(request, TEST_STACKS_DIR);
    expect(response.status).toBe(400);
  });
});

describe('parseContainerNames', () => {
  test('extracts container_name values', () => {
    const compose = `services:
  web:
    container_name: my-web
    image: nginx
  db:
    container_name: my-db
    image: postgres`;
    expect(parseContainerNames(compose)).toEqual(['my-web', 'my-db']);
  });

  test('handles quoted container names', () => {
    const compose = `services:
  app:
    container_name: "my-app"`;
    expect(parseContainerNames(compose)).toEqual(['my-app']);
  });

  test('handles single-quoted container names', () => {
    const compose = `services:
  app:
    container_name: 'my-app'`;
    expect(parseContainerNames(compose)).toEqual(['my-app']);
  });

  test('returns empty array when no container_name is present', () => {
    const compose = `services:
  app:
    image: nginx`;
    expect(parseContainerNames(compose)).toEqual([]);
  });

  test('returns the literal string for container names with unresolved env var syntax', () => {
    // parseContainerNames does simple regex extraction; it does not interpolate
    // env vars. Resolution happens upstream in handleStackDeploy via
    // `docker compose config` before this function is called during force-recreate.
    const compose = `services:
  web:
    container_name: \${APP_NAME}-web`;
    expect(parseContainerNames(compose)).toEqual(['${APP_NAME}-web']);
  });
});

describe('handleStackDeploy: force recreate', () => {
  test('runs docker rm -f for each container_name then docker compose up --force-recreate', async () => {
    const spawnCalls: { cmd: string[] }[] = [];
    const trackingSpawn = mock((opts: any) => {
      spawnCalls.push({ cmd: opts.cmd });
      return {
        exited: Promise.resolve(0),
        stdout: emptyStream(),
        stderr: emptyStream(),
      };
    });

    const body = {
      stack: 'myapp',
      composeContent: `services:
  web:
    container_name: myapp-web
    image: nginx
  db:
    container_name: myapp-db
    image: postgres`,
      forceRecreate: true,
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, trackingSpawn as any);
    expect(response.status).toBe(200);

    // Should have called docker rm -f for each container_name
    const rmCalls = spawnCalls.filter(c => c.cmd.includes('rm'));
    expect(rmCalls).toHaveLength(2);
    expect(rmCalls[0].cmd).toEqual(['docker', 'rm', '-f', 'myapp-web']);
    expect(rmCalls[1].cmd).toEqual(['docker', 'rm', '-f', 'myapp-db']);

    // Final compose up should include --force-recreate
    const upCall = spawnCalls.find(c => c.cmd.includes('up'));
    expect(upCall).toBeDefined();
    expect(upCall!.cmd).toContain('--force-recreate');
  });

  test("reads the container names with the stack's folder as project directory, where .env is", async () => {
    const commands: string[][] = [];
    const spawn = mock((options: { cmd: string[] }) => {
      commands.push(options.cmd);
      return { exited: Promise.resolve(0), stdout: emptyStream(), stderr: emptyStream() };
    });
    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      body: JSON.stringify({ stack: 'myapp', composeContent: 'services: {}', forceRecreate: true }),
    });
    await handleStackDeploy(request, TEST_STACKS_DIR, spawn as unknown as SpawnFn);
    expect(commands.find((command) => command.at(-1) === 'config')?.slice(-3)).toEqual(['--project-directory', join(TEST_STACKS_DIR, 'myapp'), 'config']);
  });

  test('uses resolved container names from docker compose config when force recreating', async () => {
    const spawnCalls: { cmd: string[] }[] = [];
    const trackingSpawn = mock((opts: any) => {
      spawnCalls.push({ cmd: opts.cmd });
      // Return resolved YAML from `docker compose config`
      if (opts.cmd.includes('config')) {
        const resolvedYaml = `services:
  web:
    container_name: myapp-web
    image: nginx`;
        return {
          exited: Promise.resolve(0),
          stdout: new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode(resolvedYaml)); c.close(); },
          }),
          stderr: emptyStream(),
        };
      }
      return {
        exited: Promise.resolve(0),
        stdout: emptyStream(),
        stderr: emptyStream(),
      };
    });

    const body = {
      stack: 'myapp',
      composeContent: `services:
  web:
    container_name: \${APP_NAME}-web
    image: nginx`,
      forceRecreate: true,
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, trackingSpawn as any);
    expect(response.status).toBe(200);

    // docker rm -f should target the resolved name, not the literal placeholder
    const rmCalls = spawnCalls.filter(c => c.cmd.includes('rm'));
    expect(rmCalls).toHaveLength(1);
    expect(rmCalls[0].cmd).toEqual(['docker', 'rm', '-f', 'myapp-web']);
  });

  test('falls back to raw compose content when docker compose config fails', async () => {
    const spawnCalls: { cmd: string[] }[] = [];
    const trackingSpawn = mock((opts: any) => {
      spawnCalls.push({ cmd: opts.cmd });
      // Simulate docker compose config failure
      if (opts.cmd.includes('config')) {
        return {
          exited: Promise.resolve(1),
          stdout: emptyStream(),
          stderr: new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode('error: config failed')); c.close(); },
          }),
        };
      }
      return {
        exited: Promise.resolve(0),
        stdout: emptyStream(),
        stderr: emptyStream(),
      };
    });

    const body = {
      stack: 'myapp',
      composeContent: `services:
  web:
    container_name: myapp-web
    image: nginx`,
      forceRecreate: true,
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, trackingSpawn as any);
    expect(response.status).toBe(200);

    // Falls back to raw content; literal name is still used
    const rmCalls = spawnCalls.filter(c => c.cmd.includes('rm'));
    expect(rmCalls).toHaveLength(1);
    expect(rmCalls[0].cmd).toEqual(['docker', 'rm', '-f', 'myapp-web']);
  });

  test('does not run docker rm or --force-recreate when forceRecreate is false', async () => {
    const spawnCalls: { cmd: string[] }[] = [];
    const trackingSpawn = mock((opts: any) => {
      spawnCalls.push({ cmd: opts.cmd });
      return {
        exited: Promise.resolve(0),
        stdout: emptyStream(),
        stderr: emptyStream(),
      };
    });

    const body = {
      stack: 'myapp',
      composeContent: `services:
  web:
    container_name: myapp-web
    image: nginx`,
      forceRecreate: false,
    };

    const request = new Request('http://localhost/stacks/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const response = await handleStackDeploy(request, TEST_STACKS_DIR, trackingSpawn as any);
    expect(response.status).toBe(200);

    // No rm calls
    const rmCalls = spawnCalls.filter(c => c.cmd.includes('rm'));
    expect(rmCalls).toHaveLength(0);

    // No --force-recreate
    const upCall = spawnCalls.find(c => c.cmd.includes('up'));
    expect(upCall).toBeDefined();
    expect(upCall!.cmd).not.toContain('--force-recreate');
  });
});

describe('a stack that needs an image build', () => {
  const PRESENT = { 'here:1': {}, 'app-built': {} };
  const handlers = { deploy: handleStackDeploy, recreate: handleStackDeploy, update: handleStackUpdate, start: handleStackStart };
  type Action = keyof typeof handlers;

  async function run(action: Action, services: Record<string, object>, pullable: string[] = []) {
    const composeContent = 'services: {}';
    mkdirSync(join(TEST_STACKS_DIR, 'app'), { recursive: true });
    writeFileSync(join(TEST_STACKS_DIR, 'app', 'docker-compose.yml'), composeContent);
    const cmds: string[] = [];
    const images: Record<string, object> = { ...PRESENT };
    const spawn = (opts: { cmd: string[] }) => {
      cmds.push(opts.cmd.filter((part) => !part.includes('/')).slice(1).join(' ').replace('compose -f ', ''));
      if (!opts.cmd.includes('pull')) return finishedProcess();
      const wanted = opts.cmd.slice(opts.cmd.indexOf('--') + 1).map((name) => String(Reflect.get(services[name] ?? {}, 'image')));
      const denied = wanted.filter((image) => !pullable.includes(image));
      for (const image of wanted) if (pullable.includes(image)) images[image] = {};
      return finishedProcess({ stderr: denied.map((image) => `pull of ${image} denied\n`), exitCode: denied.length });
    };
    const body = { stack: 'app', composeContent, forceRecreate: action === 'recreate', scope: 'stack' };
    const request = new Request('http://localhost/stacks/x', { method: 'POST', body: JSON.stringify(body) });
    const response = await handlers[action](request, TEST_STACKS_DIR, withComposeReads(spawn, { services, images }) as unknown as SpawnFn);
    return { status: response.status, body: zAgentStackResponse.parse(await response.json()), cmds };
  }

  test.each<Action>(['deploy', 'recreate', 'update', 'start'])('is refused by %s before any command that changes the host', async (action) => {
    const result = await run(action, { web: { image: 'here:1' }, shop: { build: {} } });

    expect(result).toEqual({
      status: 500,
      body: { status: 'failed', exitCode: 1, stdout: 'Image app-shop would have to be built.\n', stderr: `${IMAGE_BUILD_REFUSED}\n` },
      cmds: [],
    });
  });

  test.each([
    ['its image cannot be downloaded', { image: 'gone:1', build: {} }, ['pull -- shop'], 'pull of gone:1 denied\nImage gone:1 would have to be built.\n'],
    ['it may not be downloaded', { image: 'gone:1', build: {}, pull_policy: 'never' }, [], 'Image gone:1 would have to be built.\n'],
    ['its policy asks for a build', { image: 'here:1', build: {}, pull_policy: 'build' }, [], 'Image here:1 would have to be built.\n'],
  ])('is refused when %s', async (_case, shop, cmds, stdout) => {
    const result = await run('deploy', { shop });

    expect(result.cmds).toEqual(cmds);
    expect(result.body).toMatchObject({ status: 'failed', stdout, stderr: `${IMAGE_BUILD_REFUSED}\n` });
  });

  test.each([
    ['its named image is on the host', { shop: { image: 'here:1', build: {} } }, ['up -d --no-build --remove-orphans']],
    ['it runs no container (scale)', { shop: { build: {}, scale: 0 } }, ['up -d --no-build --remove-orphans']],
    ['it runs no container (replicas)', { shop: { build: {}, deploy: { replicas: 0 } } }, ['up -d --no-build --remove-orphans']],
    ['Compose built its image earlier', { built: { build: {} } }, ['up -d --no-build --remove-orphans']],
    ['its image can be downloaded', { shop: { image: 'public:1', build: {} } }, ['pull -- shop', 'up -d --no-build --remove-orphans']],
  ])('is no such stack when %s', async (_case, services, cmds) => {
    const result = await run('deploy', services, ['public:1']);

    expect(result).toMatchObject({ status: 200, body: { status: 'success' }, cmds });
  });

  test('downloads nothing when another service has to be built anyway', async () => {
    const result = await run('deploy', { a: { image: 'public:1', build: {} }, b: { build: {} } }, ['public:1']);

    expect(result.cmds).toEqual([]);
    expect(result.body.stdout).toBe('Image app-b would have to be built.\n');
  });

  describe('downloads of the check', () => {
    const services = { a: { image: 'public:1', build: {} }, b: { image: 'public:2', build: {} } };
    const request = () => new Request('http://localhost/stacks/deploy', { method: 'POST', body: JSON.stringify({ stack: 'app', composeContent: 'services: {}' }) });

    test('that take too long are reported as a timeout, not as a build', async () => {
      const proc = new ControlledProcess();
      proc.write('stderr', 'Image public:1 Pulling\n');
      const cmds: string[] = [];
      const spawn = (opts: { cmd: string[] }) => { cmds.push(opts.cmd.slice(4).join(' ')); return proc; };

      const response = await handleStackDeploy(request(), TEST_STACKS_DIR, withComposeReads(spawn, { services }) as unknown as SpawnFn, 20);

      expect(await response.json()).toMatchObject({ status: 'failed', stderr: 'Process timed out after 0.02s. Image public:1 Pulling' });
      expect(cmds).toEqual(['pull -- a b']);
    });

    test('leave the start only what is left of the time limit', async () => {
      const images: Record<string, object> = {};
      const clock = spyOn(performance, 'now').mockReturnValue(0);
      const limits: unknown[] = [];
      const timers = spyOn(globalThis, 'setTimeout').mockImplementation(((_run: () => void, ms: number) => { limits.push(ms); return 1; }) as unknown as typeof setTimeout);
      const spawn = (opts: { cmd: string[] }) => {
        if (opts.cmd.includes('pull')) {
          clock.mockReturnValue(100_500);
          images['public:1'] = images['public:2'] = {};
        }
        return finishedProcess();
      };
      try {
        const response = await handleStackDeploy(request(), TEST_STACKS_DIR, withComposeReads(spawn, { services, images }) as unknown as SpawnFn);
        expect(response.status).toBe(200);
      } finally {
        timers.mockRestore();
        clock.mockRestore();
      }
      expect(limits.filter((ms) => ms !== READ_TIMEOUT_MS && ms !== DRAIN_GRACE_MS)).toEqual([300_000, 199_000]);
    });
  });

  test('starting one service asks Compose only about that service', async () => {
    const asked: string[][] = [];
    mkdirSync(join(TEST_STACKS_DIR, 'app'), { recursive: true });
    writeFileSync(join(TEST_STACKS_DIR, 'app', 'docker-compose.yml'), 'services: {}');
    const spawn = (opts: { cmd: string[] }) => { asked.push(opts.cmd.slice(4)); return finishedProcess({ exitCode: 1 }); };
    const request = new Request('http://localhost/stacks/start', { method: 'POST', body: JSON.stringify({ stack: 'app', scope: 'service', service: 'web' }) });

    await handleStackStart(request, TEST_STACKS_DIR, spawn as unknown as SpawnFn);

    expect(asked).toEqual([['config', '--format', 'json', 'web'], ['config', '--format', 'json', 'web'], ['up', '-d', '--no-build', 'web']]);
  });
});

describe('a stack whose secrets Docker Compose copies into the containers', () => {
  const FORBIDDEN = 'Error response from daemon: <html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>\n';
  const ALLOWED = 'Error response from daemon: No such container: hlm-copy-check\n';
  const actions = { deploy: handleStackDeploy, update: handleStackUpdate, start: handleStackStart };

  async function run(action: keyof typeof actions, copyAnswer: string, { exitCodes = [], replaced = false, unhealthy = false }: { exitCodes?: number[]; replaced?: boolean; unhealthy?: boolean } = {}) {
    const composeContent = 'services: {}';
    mkdirSync(join(TEST_STACKS_DIR, 'app'), { recursive: true });
    writeFileSync(join(TEST_STACKS_DIR, 'app', 'docker-compose.yml'), composeContent);
    const cmds: string[] = [];
    const spawn = (opts: { cmd: string[] }) => {
      if (opts.cmd.includes('hlm-copy-check:/file')) return finishedProcess({ stderr: [copyAnswer], exitCode: 1 });
      if (opts.cmd.includes('health=unhealthy')) return finishedProcess({ stdout: unhealthy ? ['abc\n'] : [] });
      if (opts.cmd.includes('ps')) return finishedProcess({ stdout: opts.cmd.includes('id=abc') && replaced ? [] : ['abc\n'] });
      if (opts.cmd.includes('cp')) { writeFileSync(opts.cmd.at(-1) ?? '', 'old'); return finishedProcess(); }
      cmds.push(opts.cmd.slice(4).join(' '));
      return finishedProcess({ exitCode: exitCodes[cmds.length - 1] });
    };
    const reads = { services: { web: { image: 'nginx:1', configs: [{ source: 'conf' }] } }, configs: { conf: { content: 'new' } }, images: { 'nginx:1': { RepoDigests: ['nginx@sha256:1'] } } };
    const request = new Request('http://localhost/stacks/x', { method: 'POST', body: JSON.stringify({ stack: 'app', composeContent, scope: 'stack' }) });
    const response = await actions[action](request, TEST_STACKS_DIR, withComposeReads(spawn, reads) as unknown as SpawnFn);
    return { body: zAgentStackResponse.parse(await response.json()), cmds };
  }

  test.each(['deploy', 'update', 'start'] as const)('is refused by %s before any command that changes the host when the proxy stops the copy', async (action) => {
    expect(await run(action, FORBIDDEN)).toEqual({ body: { status: 'failed', exitCode: 1, stdout: '', stderr: `${COPY_REFUSED}\n` }, cmds: [] });
  });

  test.each([
    ['deploy', ['up -d --no-build --remove-orphans', 'up -d --no-build --remove-orphans --force-recreate --no-deps web']],
    ['update', ['pull --ignore-buildable', 'up -d --no-build --remove-orphans', 'up -d --no-build --remove-orphans --force-recreate --no-deps web']],
    ['start', ['up -d --no-build']],
  ] as const)('on %s with a changed value runs %j', async (action, cmds) => {
    expect(await run(action, ALLOWED)).toMatchObject({ body: { status: 'success' }, cmds });
  });

  const NORMAL = 'up -d --no-build --remove-orphans';
  const REPLACE = `${NORMAL} --force-recreate --no-deps web`;
  test.each([
    ['replaces nothing more when the normal start already did', { replaced: true }, 'success', [NORMAL]],
    ['stops when the normal start fails', { exitCodes: [1] }, 'failed', [NORMAL]],
    ['fails when the container cannot be replaced', { exitCodes: [0, 1] }, 'failed', [NORMAL, REPLACE]],
    ['replaces an unhealthy container first, so that no service waits for it', { unhealthy: true }, 'success', [REPLACE, NORMAL]],
  ])('%s', async (_case, host, status, expected) => {
    const { body, cmds } = await run('deploy', ALLOWED, host);
    expect(body).toMatchObject({ status });
    expect(cmds).toEqual(expected);
  });
});

describe('handleStackStart', () => {
  test('returns 404 when compose file does not exist', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'nostack', scope: 'stack' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(404);
  });

  test('runs docker compose start for whole stack when scope is stack', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'stack' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, withComposeReads(successSpawn) as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('up');
    expect(cmd).toContain('-d');
    expect(cmd).not.toContain('web');
    // start maps to `up -d`, NOT `up -d --remove-orphans` (which is deploy-only)
    expect(cmd).not.toContain('--remove-orphans');
  });

  test('appends service name when scope is service', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service', service: 'web' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, withComposeReads(successSpawn) as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('up');
    expect(cmd).toContain('web');
  });

  test('returns 400 when scope is service but service field is missing', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });

  test('returns 400 for invalid scope', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'container' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });
});

describe('handleStackStop', () => {
  test('returns 404 when compose file does not exist', async () => {
    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'nostack', scope: 'stack' }),
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(404);
  });

  test('runs docker compose stop for whole stack', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'stack' }),
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('stop');
    expect(cmd).not.toContain('web');
  });

  test('appends service name when scope is service', async () => {
    const stackDir = join(TEST_STACKS_DIR, 'myapp');
    mkdirSync(stackDir, { recursive: true });
    await Bun.write(join(stackDir, 'docker-compose.yml'), 'services:\n  web:\n    image: nginx\n');

    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service', service: 'db' }),
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(200);
    const cmd = (successSpawn.mock.calls[0] as any)[0].cmd as string[];
    expect(cmd).toContain('stop');
    expect(cmd).toContain('db');
  });
});

describe('handleStackStart: path containment', () => {
  test('accepts a valid stack when stacksDir has a trailing slash', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'mystack', scope: 'stack' }),
    });
    // Stack does not exist — expect 404 rather than a false 400 from path check.
    const response = await handleStackStart(request, TEST_STACKS_DIR + '/', successSpawn as any);
    expect(response.status).toBe(404);
  });
});

describe('handleStackStart: subprocess timeout', () => {
  test('returns 500 with timeout message when subprocess exceeds deadline', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackStart(request, TEST_STACKS_DIR, withComposeReads(hangingSpawn) as any, 10);
    const result = await response.json();
    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out');
  });
});

describe('handleStackStart: spawn failure', () => {
  test('returns 500 with detail when spawn throws', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    const throwSpawn = mock(() => { throw new Error('EACCES'); });

    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackStart(request, TEST_STACKS_DIR, throwSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
  });
});

describe('handleStackStart: invalid service name', () => {
  test('returns 400 when service name contains invalid characters', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service', service: '--help' }),
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });
});

describe('handleStackStop: path containment', () => {
  test('accepts a valid stack when stacksDir has a trailing slash', async () => {
    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'mystack', scope: 'stack' }),
    });
    // Stack does not exist — expect 404 rather than a false 400 from path check.
    const response = await handleStackStop(request, TEST_STACKS_DIR + '/', successSpawn as any);
    expect(response.status).toBe(404);
  });
});

describe('handleStackStop: subprocess timeout', () => {
  test('returns 500 with timeout message when subprocess exceeds deadline', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    let resolveExited: (code: number) => void;
    const hangingSpawn = mock(() => ({
      exited: new Promise<number>((resolve) => { resolveExited = resolve; }),
      stdout: emptyStream(),
      stderr: emptyStream(),
      kill: mock(() => { resolveExited(137); }),
    }));

    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackStop(request, TEST_STACKS_DIR, hangingSpawn as any, 10);
    const result = await response.json();
    expect(response.status).toBe(500);
    expect(result.status).toBe('failed');
    expect(result.stderr).toContain('timed out');
  });
});

describe('handleStackStop: spawn failure', () => {
  test('returns 500 with detail when spawn throws', async () => {
    mkdirSync(join(TEST_STACKS_DIR, 'traefik'), { recursive: true });
    await Bun.write(join(TEST_STACKS_DIR, 'traefik', 'docker-compose.yml'), 'services: {}');

    const throwSpawn = mock(() => { throw new Error('EACCES'); });

    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'traefik', scope: 'stack' }),
    });

    const response = await handleStackStop(request, TEST_STACKS_DIR, throwSpawn as any);
    expect(response.status).toBe(500);
    const result = await response.json();
    expect(result.error).toContain('Failed to execute docker compose');
  });
});

describe('handleStackStop: invalid service name', () => {
  test('returns 400 when service name contains invalid characters', async () => {
    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'service', service: '--timeout' }),
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });
});

describe('handleStackStop: invalid scope', () => {
  test('returns 400 for invalid scope value', async () => {
    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack: 'myapp', scope: 'container' }),
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
  });
});

describe('handleStackStart: invalid JSON body', () => {
  test('returns 400 for malformed JSON', async () => {
    const request = new Request('http://localhost/stacks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    const response = await handleStackStart(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });
});

describe('handleStackStop: invalid JSON body', () => {
  test('returns 400 for malformed JSON', async () => {
    const request = new Request('http://localhost/stacks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    const response = await handleStackStop(request, TEST_STACKS_DIR, successSpawn as any);
    expect(response.status).toBe(400);
    const result = await response.json();
    expect(result.error).toStartWith('Invalid JSON:');
  });
});
