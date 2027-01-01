import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { agentEnv } from '../env';
import { runBuffered, type ProcessSpec, type SpawnFn } from './compose-run';
import { wholeEnv, type EnvSource } from './env';

const READ_VALUES_TIMEOUT_MS = 15_000;
const READ_VALUES_FILE = join(import.meta.dir, 'read-stack-values.compose.yml');

export type DockerCommand = ['docker', ...string[]];
export type StackProcess = (command: DockerCommand) => ProcessSpec;

/** An empty value counts as not set, because the manager also writes a line for a variable that has no value yet. */
function readStackNames(stackDir: string): Set<string> {
  let content: string;
  try {
    content = readFileSync(join(stackDir, '.env'), 'utf-8');
  } catch {
    // Compose reads the same file and reports why it cannot.
    return new Set();
  }
  return new Set(Object.entries(parseEnv(content)).filter(([, value]) => value).map(([name]) => name));
}

/** What {@link readValuesCommand} prints. */
export const zStackValues = z.object({
  'x-home': z.string(),
  services: z.object({ stack: z.object({ environment: z.partialRecord(z.string(), z.string()).default({}) }) }),
});

/** Prints the values of the stack's `.env` as Compose reads them. It fails when there is no such file. */
export function readValuesCommand(stackDir: string): DockerCommand {
  return ['docker', 'compose', '-f', READ_VALUES_FILE, '--project-directory', stackDir, 'config', '--format', 'json'];
}

/** `compose config` prints each `$` of a value twice. */
export function unescapeDollars(value = ''): string {
  return value.replaceAll('$$', () => '$');
}

/** Asks Compose, because a value can use other variables, and quotes and backslashes follow Compose's own rules. */
async function readHomeAndPwd(spawn: SpawnFn, inStack: StackProcess, stackDir: string): Promise<{ HOME?: string; PWD?: string }> {
  const result = await runBuffered(spawn, inStack(readValuesCommand(stackDir)), READ_VALUES_TIMEOUT_MS).catch(() => null);
  // Going on without HOME could mount another folder than the one the stack asks for.
  if (result?.timedOut) throw new Error(`Reading the .env file in ${stackDir} timed out after ${READ_VALUES_TIMEOUT_MS / 1000}s`);
  // The stack's own command reads the same .env next, fails in the same way and reports why.
  if (result?.exitCode !== 0) return {};
  const { 'x-home': home, services } = zStackValues.parse(JSON.parse(result.stdout));
  return { HOME: unescapeDollars(home), PWD: unescapeDollars(services.stack.environment.PWD) };
}

/**
 * Prepares the docker commands of one stack.
 *
 * Compose fills in `${NAME}` from its own environment first and from the stack's `.env` second. So a variable that
 * the stack sets is left out of the environment here, or the agent's variable of that name would win. Docker and
 * Compose use some of these variables themselves, and the code below replaces those.
 */
export async function stackProcess(stack: string, stackDir: string, spawn: SpawnFn): Promise<StackProcess> {
  const stackNames = readStackNames(stackDir);
  const agentDockerConfig = agentEnv.DOCKER_CONFIG || join(homedir(), '.docker');

  const executable = stackNames.has('PATH') ? Bun.which('docker') ?? 'docker' : 'docker';
  const options: string[] = [];
  if (stackNames.has('DOCKER_HOST') && agentEnv.DOCKER_HOST) options.push('--host', agentEnv.DOCKER_HOST);
  if (stackNames.has('DOCKER_CONFIG')) options.push('--config', agentDockerConfig);

  const agentValues = {
    // Docker reads either spelling, and needs the agent's exceptions to reach the socket proxy past an HTTP_PROXY.
    ...(stackNames.has('NO_PROXY') && agentEnv.NO_PROXY ? { no_proxy: agentEnv.NO_PROXY } : {}),
    ...wholeEnv(),
    // As a variable and not as an option, because an image build does not get the options.
    ...(stackNames.has('HOME') ? { DOCKER_CONFIG: agentDockerConfig } : {}),
  };
  const env: EnvSource = {
    ...Object.fromEntries(Object.entries(agentValues).filter(([name]) => !stackNames.has(name))),
    COMPOSE_PROJECT_NAME: stack,
  };
  const inStack: StackProcess = ([, ...args]) => ({ cmd: [executable, ...options, ...args], cwd: stackDir, env });

  if (stackNames.has('HOME') || stackNames.has('PWD')) {
    const { HOME, PWD } = await readHomeAndPwd(spawn, inStack, stackDir);
    // Compose needs HOME itself: without it, `~/data` is a folder named `~` inside the stack's folder.
    if (stackNames.has('HOME') && HOME !== undefined) env.HOME = HOME || homedir();
    // When PWD is missing, Compose fills in the stack's folder and never looks in .env.
    if (stackNames.has('PWD') && PWD) env.PWD = PWD;
  }
  return inStack;
}
