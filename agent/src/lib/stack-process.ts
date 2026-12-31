import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { agentEnv } from '../env';
import type { ProcessSpec } from './compose-run';
import { wholeEnv, type EnvSource } from './env';

/** An empty value counts as not set, because the manager also writes a line for a variable that has no value yet. */
function readStackValues(stackDir: string): EnvSource {
  let content: string;
  try {
    content = readFileSync(join(stackDir, '.env'), 'utf-8');
  } catch {
    // Compose reads the same file and reports why it cannot.
    return {};
  }
  return Object.fromEntries(Object.entries(parseEnv(content)).filter(([, value]) => value));
}

/**
 * Prepares the docker commands of one stack.
 *
 * Compose fills in `${NAME}` from its own environment first and from the stack's `.env` second. So a variable that
 * the stack sets is left out of the environment here, or the agent's variable of that name would win. What docker
 * itself needs from such a variable is passed in another way.
 */
export function stackProcess(stack: string, stackDir: string): (docker: ['docker', ...string[]]) => ProcessSpec {
  const stackValues = readStackValues(stackDir);
  const agentDockerConfig = agentEnv.DOCKER_CONFIG || join(homedir(), '.docker');

  const executable = stackValues.PATH ? Bun.which('docker') ?? 'docker' : 'docker';
  const options: string[] = [];
  if (stackValues.DOCKER_HOST && agentEnv.DOCKER_HOST) options.push('--host', agentEnv.DOCKER_HOST);
  if (stackValues.DOCKER_CONFIG) options.push('--config', agentDockerConfig);

  const agentValues = { ...(stackValues.HOME ? { DOCKER_CONFIG: agentDockerConfig } : {}), ...wholeEnv() };
  const env = {
    ...Object.fromEntries(Object.entries(agentValues).filter(([name]) => !stackValues[name])),
    // Without HOME, Compose takes `~/data` for a folder named `~`. Without PWD, it uses its own folder as the value.
    ...(stackValues.HOME ? { HOME: stackValues.HOME } : {}),
    ...(stackValues.PWD ? { PWD: stackValues.PWD } : {}),
    COMPOSE_PROJECT_NAME: stack,
  };

  return ([, ...args]) => ({ cmd: [executable, ...options, ...args], cwd: stackDir, env });
}
