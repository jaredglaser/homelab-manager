import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { agentEnv } from '../env';
import { COPY_REFUSED, emptyValuesMessage, missingValuesMessage } from '../types/protocol';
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
    depends_on: z.partialRecord(z.string(), z.object({ restart: z.boolean().optional() })).optional(),
    volumes_from: z.array(z.string()).nullish(),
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
  return Object.entries(services).flatMap(([service, { secrets: usedSecrets, configs: usedConfigs, scale, deploy }]) => {
    if ((scale ?? deploy?.replicas) === 0) return [];
    const filesOf = (used: z.infer<typeof zUses>, definitions: typeof secrets, folder: string) => (used ?? []).flatMap(({ source, target }) => {
      // `compose config` leaves out an empty `content`.
      const { environment: variable, content, file, external } = definitions[source] ?? { external: true };
      if (file !== undefined || external) return [];
      const value = variable === undefined ? unescapeDollars(content) : valueOf(variable);
      return [{ service, source, path: posix.resolve(folder, target ?? source), variable, value }];
    });
    return [...filesOf(usedSecrets, secrets, '/run/secrets'), ...filesOf(usedConfigs, configs, '/')];
  });
}

/**
 * Adds the services that have to be replaced with these: the ones that use their volumes, and the ones with `restart: true`
 * in their `depends_on`. Compose writes that itself for a service that shares the network of another one.
 */
function withDependents(names: string[], services: z.infer<typeof zConfig>['services']): string[] {
  const all = new Set(names);
  for (const name of all) {
    for (const [dependent, { depends_on, volumes_from }] of Object.entries(services)) {
      if (depends_on?.[name]?.restart || volumes_from?.some((from) => from.split(':')[0] === name)) all.add(dependent);
    }
  }
  return [...all];
}

/** The variables of a text that have no value. One with a default, such as `${NAME:-}`, may be empty. */
function emptyVariables(text: string, valueOf: ValueOf): string[] {
  const names = [...text.matchAll(/\$\$|\$\{\w+(?:\?[^}]*)?\}|\$\w+/g)].flatMap(([part]) => /\w+/.exec(part)?.[0] ?? []);
  return names.filter((name) => !valueOf(name));
}

export interface CopiedValuesCheck {
  /** Why the run has to stop here. */
  refusal?: string;
  /** The containers that hold another value than the one the stack has now. */
  outdated: string[];
  /** The services of those containers, and the ones that have to be replaced with them. */
  services: string[];
}

const UP_TO_DATE: CopiedValuesCheck = { outdated: [], services: [] };

/**
 * Looks at the secrets and configs whose value is in a variable or in the compose file itself. Compose copies these into
 * a container when it starts it, after it has removed the old one. So a copy that cannot work would leave the app down,
 * and this check finds that out first. Compose also keeps a container running when only such a value changed, so the
 * check can compare the files in the running containers with the stack. When the check itself fails, the run goes on.
 */
export async function checkCopiedValues(
  io: ComposeFlowIO,
  stack: string,
  stackDir: string,
  composePath: string,
  inStack: StackProcess,
  { service, compare }: { service?: string; compare: boolean },
): Promise<CopiedValuesCheck> {
  const compose: DockerCommand = ['docker', 'compose', '-f', composePath];
  const read = (command: DockerCommand) => io.runQuiet(inStack(command), READ_TIMEOUT_MS);
  const readJson = async <T>(schema: z.ZodType<T>, command: DockerCommand): Promise<T> => schema.parse(JSON.parse((await read(command)).stdout));

  /** The file in a container, empty when there is none. Null when it cannot be read. */
  async function readHeld(id: string, path: string, target: string): Promise<string | null> {
    try {
      const copied = await read(['docker', 'cp', '--follow-link', `${id}:${path}`, target]);
      if (copied.exitCode !== 0) return /could not find the file/i.test(copied.stderr) ? '' : null;
      // For an empty value, Compose makes a folder.
      if (!statSync(target).isFile()) return '';
      // The copy has the mode of the original, which can keep its owner from reading it.
      chmodSync(target, 0o600);
      return readFileSync(target, 'utf-8');
    } catch {
      return null;
    }
  }

  async function compareWithContainers(files: CopiedFile[], valueOf: ValueOf, includesFiles: boolean, folder: string): Promise<CopiedValuesCheck> {
    const running = new Map<string, string[]>();
    for (const service of new Set(files.map((file) => file.service))) {
      const listed = await read([...compose, 'ps', '--quiet', '--status', 'running', '--status', 'restarting', service]);
      running.set(service, listed.stdout.split('\n').filter(Boolean));
    }
    let copies = 0;
    const empty = new Set<string>();
    const notCompared = new Set<string>();
    const differing = new Map<string, string>();
    const outdated = new Set<string>();
    for (const { service, source, path, variable, value } of files) {
      if (value === undefined) continue;
      for (const id of running.get(service) ?? []) {
        const held = await readHeld(id, path, join(folder, String(copies++)));
        if (held === value) continue;
        const file = `${path} of ${service}`;
        if (held === null) {
          notCompared.add(file);
          continue;
        }
        differing.set(file, service);
        outdated.add(id);
        if (held === '') continue;
        const without = variable === undefined
          ? emptyVariables((await readJson(zConfig, [...compose, 'config', '--no-interpolate', '--format', 'json'])).configs[source]?.content ?? '', valueOf)
          : [variable].filter(() => !value);
        for (const name of without) empty.add(name);
      }
    }
    // The container may hold a value that is not entered in the app yet. Replacing the container would lose it.
    if (empty.size > 0) {
      if (!includesFiles) return { ...UP_TO_DATE, refusal: emptyValuesMessage([...empty]) };
      for (const file of differing.keys()) notCompared.add(file);
      differing.clear();
      outdated.clear();
    }
    for (const file of differing.keys()) io.log(`The secret or config ${file} differs from the stack, so its containers are replaced.`);
    for (const file of notCompared) io.log(`The secret or config ${file} could not be compared with the stack. If you changed its value, use Recreate.`);
    return { outdated: [...outdated], services: [...new Set(differing.values())] };
  }

  try {
    const printed = await read([...compose, 'config', '--format', 'json', ...(service ? [service] : [])]);
    if (printed.exitCode !== 0) return UP_TO_DATE;
    const config = zConfig.parse(JSON.parse(printed.stdout));
    if (listCopiedFiles(config, () => undefined).length === 0) return UP_TO_DATE;

    const envFile = existsSync(join(stackDir, '.env')) ? (await readJson(zStackValues, readValuesCommand(stackDir))).services.stack.environment : {};
    const agentValues = inStack(['docker']).env ?? {};
    const valueOf: ValueOf = (name) => agentValues[name] ?? (envFile[name] === undefined ? undefined : unescapeDollars(envFile[name]));
    const files = listCopiedFiles(config, valueOf);
    // The socket proxy judges the address alone, so a container that does not exist shows whether it lets a copy through. Nothing is copied.
    const copy = await read(['docker', 'cp', composePath, `${NO_SUCH_CONTAINER}:/file`]);
    // Compose copies nothing for an empty value.
    if (/\b403 Forbidden\b/i.test(copy.stderr) && files.some(({ value }) => value !== '')) return { ...UP_TO_DATE, refusal: COPY_REFUSED };

    const missing = files.flatMap(({ variable, value }) => (variable !== undefined && value === undefined ? [variable] : []));
    // An included file can have an .env of its own next to it, which is not read here.
    const includesFiles = /^["']?include["']?\s*:/m.test(readFileSync(composePath, 'utf-8'));
    if (missing.length > 0 && !includesFiles) return { ...UP_TO_DATE, refusal: missingValuesMessage([...new Set(missing)]) };
    if (!compare || !/no such container/i.test(copy.stderr)) return UP_TO_DATE;

    const folder = mkdtempSync(join(agentEnv.TMPDIR, 'hlm-values-'));
    try {
      const result = await compareWithContainers(files, valueOf, includesFiles, folder);
      return { ...result, services: withDependents(result.services, config.services) };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`Failed to check the secrets and configs of ${stack}, so docker compose decides`);
    return UP_TO_DATE;
  }
}
