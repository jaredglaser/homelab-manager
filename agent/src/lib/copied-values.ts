import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { agentEnv } from '../env';
import { COPY_REFUSED, missingValuesMessage } from '../types/protocol';
import type { ComposeFlowIO } from './compose-run';
import { readValuesCommand, unescapeDollars, zStackValues, type DockerCommand, type StackProcess } from './stack-process';

const READ_TIMEOUT_MS = 15_000;
const NO_SUCH_CONTAINER = 'hlm-copy-check';

const zUses = z.array(z.object({ source: z.string(), target: z.string().optional() })).nullish();
const zDefinitions = z.partialRecord(z.string(), z.object({
  environment: z.string().optional(),
  content: z.string().optional(),
  file: z.string().optional(),
  external: z.unknown().optional(),
})).default({});
const zConfig = z.object({
  services: z.record(z.string(), z.object({
    secrets: zUses,
    configs: zUses,
    scale: z.number().optional(),
    deploy: z.object({ replicas: z.number().optional() }).nullish(),
  })).default({}),
  secrets: zDefinitions,
  configs: zDefinitions,
});

interface CopiedFile {
  service: string;
  source: string;
  path: string;
  /** The variable that is the whole value. Without one the value is a text in the compose file. */
  variable?: string;
  /** Empty when Compose copies nothing. Undefined when the variable is not set. */
  value?: string;
}

type ValueOf = (variable: string) => string | undefined;

function listCopiedFiles({ services, secrets, configs }: z.infer<typeof zConfig>, valueOf: ValueOf): CopiedFile[] {
  return Object.entries(services).flatMap(([service, { scale, deploy, ...uses }]) => {
    if ((scale ?? deploy?.replicas) === 0) return [];
    const filesOf = (used: z.infer<typeof zUses>, definitions: typeof secrets, folder: string) => (used ?? []).flatMap(({ source, target }) => {
      // `compose config` leaves out an empty `content`.
      const { environment: variable, content, file, external } = definitions[source] ?? { external: true };
      if (file !== undefined || external) return [];
      const value = variable === undefined ? unescapeDollars(content) : valueOf(variable);
      return [{ service, source, path: posix.resolve(folder, target ?? source), variable, value }];
    });
    return [...filesOf(uses.secrets, secrets, '/run/secrets'), ...filesOf(uses.configs, configs, '/')];
  });
}

/** Names that a text uses as `$NAME` or `${NAME}`, without a default. */
function plainVariables(text: string): string[] {
  return [...text.replaceAll('$$', '').matchAll(/\$(?:\{(\w+)\}|(\w+))/g)].map(([, braced, bare]) => braced ?? bare);
}

export interface CopiedValuesCheck {
  /** Why the run has to stop here. */
  refusal?: string;
  /** Whether a running container holds another value than the one the stack has now. */
  outdated: boolean;
}

/**
 * Looks at the secrets and configs whose value is in a variable or in the compose file itself. Compose copies these into
 * a container when it starts it, after it has removed the old one. So a copy that cannot work would leave the app down,
 * and this check finds that out first. Compose also keeps a container running when only such a value changed, so the
 * check compares the files in the running containers with the stack. When the check itself fails, the run goes on.
 */
export async function checkCopiedValues(
  io: ComposeFlowIO,
  stack: string,
  stackDir: string,
  composePath: string,
  inStack: StackProcess,
  service?: string,
): Promise<CopiedValuesCheck> {
  const compose: DockerCommand = ['docker', 'compose', '-f', composePath];
  const read = (command: DockerCommand) => io.runQuiet(inStack(command), READ_TIMEOUT_MS);
  const readJson = async <T>(schema: z.ZodType<T>, command: DockerCommand): Promise<T> => schema.parse(JSON.parse((await read(command)).stdout));

  /**
   * False as well when a new container would lose a value it has now, because its variable is still empty. That is a stack
   * that was started outside the app and whose values are not all entered yet.
   */
  async function isOutdated(files: CopiedFile[], valueOf: ValueOf, folder: string): Promise<boolean> {
    let copies = 0;
    let outdated = false;
    for (const { service: name, source, path, variable, value } of files) {
      if (value === undefined) continue;
      const running = await read([...compose, 'ps', '--quiet', '--status', 'running', '--status', 'restarting', name]);
      for (const id of running.stdout.split('\n').filter(Boolean)) {
        const target = join(folder, String(copies++));
        const copied = await read(['docker', 'cp', '--follow-link', `${id}:${path}`, target]);
        if (copied.exitCode !== 0 && !/could not find the file/i.test(copied.stderr)) continue;
        // For an empty value, Compose makes no file or a folder.
        const held = copied.exitCode === 0 && statSync(target).isFile() ? readFileSync(target, 'utf-8') : '';
        if (held === value) continue;
        const variables = variable === undefined
          ? plainVariables((await readJson(zConfig, [...compose, 'config', '--no-interpolate', '--format', 'json'])).configs[source]?.content ?? '')
          : [variable];
        if (!variables.every(valueOf)) return false;
        outdated = true;
      }
    }
    return outdated;
  }

  try {
    const printed = await read([...compose, 'config', '--format', 'json', ...(service ? [service] : [])]);
    if (printed.exitCode !== 0) return { outdated: false };
    const config = zConfig.parse(JSON.parse(printed.stdout));
    if (listCopiedFiles(config, () => undefined).length === 0) return { outdated: false };

    const envFile = existsSync(join(stackDir, '.env')) ? (await readJson(zStackValues, readValuesCommand(stackDir))).services.stack.environment : {};
    const agentValues = inStack(['docker']).env ?? {};
    const valueOf: ValueOf = (name) => agentValues[name] ?? (envFile[name] === undefined ? undefined : unescapeDollars(envFile[name]));
    const files = listCopiedFiles(config, valueOf);
    if (files.every(({ value }) => value === '')) return { outdated: false };

    // The socket proxy judges the address alone, so a container that does not exist shows whether it lets a copy through.
    const copy = await read(['docker', 'cp', `${NO_SUCH_CONTAINER}:/file`, '-']);
    if (/\b403 Forbidden\b/i.test(copy.stderr)) return { refusal: COPY_REFUSED, outdated: false };

    const missing = files.flatMap(({ variable, value }) => (variable !== undefined && value === undefined ? [variable] : []));
    // An included file can have an .env of its own next to it, which is not read here.
    const includesFiles = /^["']?include["']?\s*:/m.test(readFileSync(composePath, 'utf-8'));
    if (missing.length > 0 && !includesFiles) return { refusal: missingValuesMessage([...new Set(missing)]), outdated: false };
    if (!/no such container/i.test(copy.stderr)) return { outdated: false };

    const folder = mkdtempSync(join(agentEnv.TMPDIR, 'hlm-values-'));
    try {
      return { outdated: await isOutdated(files, valueOf, folder) };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`Failed to check the secrets and configs of ${stack}, so docker compose decides`);
    return { outdated: false };
  }
}
