import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stackProcess } from '../stack-process';

const AGENT = {
  HOME: '/home/agent',
  HOSTNAME: 'agent-host',
  PWD: '/app',
  TZ: 'Agent/Zone',
  DOCKER_HOST: 'tcp://socket-proxy:2375',
  DOCKER_CONFIG: undefined,
};

describe('stackProcess', () => {
  let before: NodeJS.ProcessEnv;
  let stackDir: string;

  const setAgentEnv = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const compose = (envFile?: string) => {
    if (envFile !== undefined) writeFileSync(join(stackDir, '.env'), envFile);
    const { cmd, cwd, env = {} } = stackProcess('plex', stackDir)(['docker', 'compose', 'up']);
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
  ])("runs with the agent's environment when %s", (_when, envFile) => {
    const { cmd, env } = compose(envFile);
    expect(cmd).toEqual(['docker', 'compose', 'up']);
    expect(env).toEqual({ ...before, ...AGENT, COMPOSE_PROJECT_NAME: 'plex' });
  });

  test('leaves out a variable that the stack sets, so Compose takes it from .env', () => {
    const { env } = compose(`KEY="it's {\\"a\\": 1,\\nx"\nHOSTNAME='mine'\nexport TZ=Mars # comment\nCOMPOSE_PROJECT_NAME='other'`);
    expect(env).not.toHaveProperty('HOSTNAME');
    expect(env).not.toHaveProperty('TZ');
    expect(env.HOME).toBe('/home/agent');
    expect(env.COMPOSE_PROJECT_NAME).toBe('plex');
  });

  test("passes the stack's HOME and PWD on, and keeps the agent's docker configuration", () => {
    const { cmd, env } = compose("HOME='/home/me'\nPWD='/srv'");
    expect(cmd).toEqual(['docker', 'compose', 'up']);
    expect(env).toMatchObject({ HOME: '/home/me', PWD: '/srv', DOCKER_CONFIG: join(homedir(), '.docker') });
  });

  test('still finds docker when the stack sets PATH', () => {
    using which = spyOn(Bun, 'which').mockReturnValue('/usr/local/bin/docker');
    const { cmd, env } = compose("PATH='/mine'");
    expect(which).toHaveBeenCalledWith('docker');
    expect(cmd).toEqual(['/usr/local/bin/docker', 'compose', 'up']);
    expect(env).not.toHaveProperty('PATH');
  });

  test.each([
    [undefined, join(homedir(), '.docker')],
    ['/etc/agent-docker', '/etc/agent-docker'],
  ])("still reaches the agent's Docker when the stack sets DOCKER_HOST, DOCKER_CONFIG and HOME (agent's DOCKER_CONFIG: %p)", (agentConfig, used) => {
    setAgentEnv({ DOCKER_CONFIG: agentConfig });
    const { cmd, env } = compose("DOCKER_HOST='tcp://mine:1'\nDOCKER_CONFIG='/mine'\nHOME='/home/me'");
    expect(cmd).toEqual(['docker', '--host', 'tcp://socket-proxy:2375', '--config', used, 'compose', 'up']);
    expect(env).not.toHaveProperty('DOCKER_HOST');
    expect(env).not.toHaveProperty('DOCKER_CONFIG');
  });
});
