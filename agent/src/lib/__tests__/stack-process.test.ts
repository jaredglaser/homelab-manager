import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnFn } from '../compose-run';
import { stackProcess } from '../stack-process';
import { finishedProcess } from '../test/fake-process';

const AGENT = {
  HOME: '/home/agent',
  HOSTNAME: 'agent-host',
  PWD: '/app',
  TZ: 'Agent/Zone',
  DOCKER_HOST: 'tcp://socket-proxy:2375',
  DOCKER_CONFIG: undefined,
  HTTP_PROXY: undefined,
  NO_PROXY: undefined,
  no_proxy: undefined,
};

describe('stackProcess', () => {
  let before: NodeJS.ProcessEnv;
  let stackDir: string;
  let spawn: ReturnType<typeof mock>;

  const setAgentEnv = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const composeReads = (home: string, pwd?: string) =>
    finishedProcess({ stdout: [JSON.stringify({ 'x-home': home, services: { stack: { environment: { PWD: pwd } } } })] });
  const compose = async (envFile?: string, answer = () => finishedProcess({ exitCode: 1 })) => {
    if (envFile !== undefined) writeFileSync(join(stackDir, '.env'), envFile);
    spawn = mock(answer);
    const { cmd, cwd, env = {} } = (await stackProcess('plex', stackDir, spawn as SpawnFn))(['docker', 'compose', 'up']);
    expect(cwd).toBe(stackDir);
    return { cmd, env };
  };

  beforeEach(() => {
    before = { ...process.env };
    stackDir = mkdtempSync(join(tmpdir(), 'stack-process-'));
    setAgentEnv(AGENT);
  });

  afterEach(() => {
    setAgentEnv({ ...Object.fromEntries(Object.keys(AGENT).map((name) => [name, undefined])), ...before });
    rmSync(stackDir, { recursive: true, force: true });
  });

  test.each([
    ['there is no .env', undefined],
    ['.env sets other names', "OTHER='x'"],
    ['the values are empty', "HOSTNAME=''\nHOME=''\nPATH=''\nDOCKER_HOST=''\nDOCKER_CONFIG=''"],
  ])("runs with the agent's environment when %s", async (_when, envFile) => {
    const { cmd, env } = await compose(envFile);
    expect(cmd).toEqual(['docker', 'compose', 'up']);
    expect(env).toEqual({ ...before, ...AGENT, COMPOSE_PROJECT_NAME: 'plex' });
  });

  test('leaves out a variable that the stack sets, so Compose takes it from .env', async () => {
    const { env } = await compose(`KEY="it's {\\"a\\": 1,\\nx"\nHOSTNAME='mine'\nexport TZ=Mars # comment\nCOMPOSE_PROJECT_NAME='other'`);
    expect(env).not.toHaveProperty('HOSTNAME');
    expect(env).not.toHaveProperty('TZ');
    expect(env.HOME).toBe('/home/agent');
    expect(env.COMPOSE_PROJECT_NAME).toBe('plex');
  });

  test("passes on the HOME and PWD that Compose reads, and keeps the agent's docker configuration", async () => {
    setAgentEnv({ DOCKER_CONFIG: '' });
    const { cmd, env } = await compose("HOME=${BASE}/me\nPWD=${BASE}/$x\nBASE=/b", () => composeReads('/b/me', '/b/$$x'));
    expect(cmd).toEqual(['docker', 'compose', 'up']);
    expect(env).toMatchObject({ HOME: '/b/me', PWD: '/b/$x', DOCKER_CONFIG: join(homedir(), '.docker') });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test("keeps the agent's HOME when the stack's turns out empty", async () => {
    const { env } = await compose('HOME=${UNSET}', () => composeReads(''));
    expect(env.HOME).toBe(homedir());
  });

  test.each([
    ['Compose cannot read .env', () => finishedProcess({ exitCode: 1 })],
    ['docker does not start', () => { throw new Error('no docker'); }],
  ])("leaves HOME out when %s, so the stack's own command reports it", async (_when, answer) => {
    const { env } = await compose('HOME=/me', answer);
    expect(env).not.toHaveProperty('HOME');
  });

  test('refuses to go on without HOME when reading it takes too long', async () => {
    const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => { run(); return 0; }) as unknown as typeof setTimeout);
    const hung = { ...finishedProcess(), exited: new Promise<number>(() => undefined) };
    const error: unknown = await compose('HOME=/me', () => hung).catch((e: unknown) => e);
    timer.mockRestore();
    expect(String(error)).toContain('timed out after 15s');
  });

  test.each([
    ["NO_PROXY='mine'", 'socket-proxy'],
    ["NO_PROXY='mine'\nno_proxy='mine'", undefined],
    ["OTHER='x'", undefined],
  ])("keeps the agent's proxy exceptions under the other spelling (%p)", async (envFile, lowerCase) => {
    setAgentEnv({ HTTP_PROXY: 'http://proxy:3128', NO_PROXY: 'socket-proxy' });
    const { env } = await compose(envFile);
    expect(env.no_proxy).toBe(lowerCase);
    expect(env.HTTP_PROXY).toBe('http://proxy:3128');
  });

  test('still finds docker when the stack sets PATH', async () => {
    using which = spyOn(Bun, 'which').mockReturnValue('/usr/local/bin/docker');
    const { cmd, env } = await compose("PATH='/mine'");
    expect(which).toHaveBeenCalledWith('docker');
    expect(cmd).toEqual(['/usr/local/bin/docker', 'compose', 'up']);
    expect(env).not.toHaveProperty('PATH');
  });

  test.each([
    [undefined, join(homedir(), '.docker')],
    ['/etc/agent-docker', '/etc/agent-docker'],
  ])("still reaches the agent's Docker when the stack sets DOCKER_HOST, DOCKER_CONFIG and HOME (agent's DOCKER_CONFIG: %p)", async (agentConfig, used) => {
    setAgentEnv({ DOCKER_CONFIG: agentConfig });
    const { cmd, env } = await compose("DOCKER_HOST='tcp://mine:1'\nDOCKER_CONFIG='/mine'\nHOME='/home/me'");
    expect(cmd).toEqual(['docker', '--host', 'tcp://socket-proxy:2375', '--config', used, 'compose', 'up']);
    expect(env).not.toHaveProperty('DOCKER_HOST');
    expect(env).not.toHaveProperty('DOCKER_CONFIG');
  });
});
