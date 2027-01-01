import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { agentEnv } from '../env';
import { COPY_REFUSED, emptiedValuesMessage, missingValuesMessage } from '../types/protocol';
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

/** Adds the services that ask for a restart whenever one of these is replaced (`depends_on` with `restart: true`). */
function withDependents(names: string[], services: z.infer<typeof zConfig>['services']): string[] {
  const all = new Set(names);
  for (const name of all) {
    for (const [dependent, { depends_on }] of Object.entries(services)) if (depends_on?.[name]?.restart) all.add(dependent);
  }
  return [...all];
}

/**
 * The texts that stand between the literals of a template line, for example `x` for `pw=` in `pw=x`. Null when the line
 * doesn't fit. Each literal is searched from left to right only once, so a long line cannot block the agent.
 */
function textsBetween(literals: string[], line: string): string[] | null {
  const last = literals.length - 1;
  if (!line.startsWith(literals[0])) return null;
  let position = literals[0].length;
  const texts: string[] = [];
  for (const [index, literal] of literals.entries()) {
    if (index === 0) continue;
    const found = index === last ? line.length - literal.length : line.indexOf(literal, position);
    if (found < position || !line.startsWith(literal, found)) return null;
    texts.push(line.slice(position, found));
    position = found + literal.length;
  }
  return position === line.length ? texts : null;
}

/**
 * The variables of a config text that have no value, but had one when the text was copied into a container. A line of the
 * container's file shows it: `password=x`, where the stack's text is `password=${PW}`. When several lines fit, such as
 * the passwords of two sections, one without a value is enough to let the variable be empty.
 */
function lostVariables(text: string, held: string, valueOf: ValueOf): string[] {
  const lines = text.trimEnd().split('\n');
  const heldLines = lines.length === 1 ? [held.trimEnd()] : held.split('\n');
  return lines.flatMap((line) => {
    const literals = [''];
    /** What stands between two literals: the empty variables, and the text that the others give now. Null is unknown. */
    const gaps: { empty: string[]; filled: string | null }[] = [];
    let inGap = false;
    for (const part of line.split(/(\$\$|\$\w+|\$\{[^}]*\})/)) {
      if (part === '') continue;
      if (part === '$$' || part === '$' || !part.startsWith('$')) {
        literals[literals.length - 1] += part === '$$' ? '$' : part;
        inGap = false;
        continue;
      }
      if (!inGap) {
        literals.push('');
        gaps.push({ empty: [], filled: '' });
        inGap = true;
      }
      const gap = gaps[gaps.length - 1];
      const name = /^\$(?:\{(?=\w+\}))?(\w+)/.exec(part)?.[1];
      const value = name && valueOf(name);
      if (name && !value) gap.empty.push(name);
      else gap.filled = value && gap.filled !== null ? gap.filled + value : null;
    }
    // A line that is only a variable looks like every other line.
    if (lines.length > 1 && !literals.join('').trim()) return [];
    const fitting = heldLines.flatMap((heldLine) => textsBetween(literals, heldLine) ?? []);
    return gaps.flatMap(({ empty, filled }, index) => {
      const texts = fitting.filter((_text, position) => position % gaps.length === index);
      return filled !== null && texts.length > 0 && texts.every((found) => found && found !== filled) ? empty : [];
    });
  });
}

export interface CopiedValuesCheck {
  /** Why the run has to stop here. */
  refusal?: string;
  /** The services to replace, because a running container holds another value than the one the stack has now. */
  outdated: string[];
}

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
    const lost = new Set<string>();
    const unread = new Set<string>();
    const differing = new Map<string, string>();
    for (const { service, source, path, variable, value } of files) {
      if (value === undefined) continue;
      for (const id of running.get(service) ?? []) {
        const held = await readHeld(id, path, join(folder, String(copies++)));
        if (held === value) continue;
        const file = `${path} of ${service}`;
        if (held === null) {
          unread.add(file);
          continue;
        }
        const without = variable === undefined
          ? lostVariables((await readJson(zConfig, [...compose, 'config', '--no-interpolate', '--format', 'json'])).configs[source]?.content ?? '', held, valueOf)
          : [variable].filter(() => !value);
        for (const name of without) lost.add(name);
        if (without.length === 0) differing.set(file, service);
      }
    }
    // Most likely the stack was started outside the app and not all its values are entered yet.
    if (lost.size > 0) return includesFiles ? { outdated: [] } : { refusal: emptiedValuesMessage([...lost]), outdated: [] };
    for (const file of differing.keys()) io.log(`The secret or config ${file} differs from the stack, so its containers are replaced.`);
    for (const file of unread) io.log(`The secret or config ${file} could not be read. If you changed its value, use Recreate.`);
    return { outdated: [...new Set(differing.values())] };
  }

  try {
    const printed = await read([...compose, 'config', '--format', 'json', ...(service ? [service] : [])]);
    if (printed.exitCode !== 0) return { outdated: [] };
    const config = zConfig.parse(JSON.parse(printed.stdout));
    if (listCopiedFiles(config, () => undefined).length === 0) return { outdated: [] };

    const envFile = existsSync(join(stackDir, '.env')) ? (await readJson(zStackValues, readValuesCommand(stackDir))).services.stack.environment : {};
    const agentValues = inStack(['docker']).env ?? {};
    const valueOf: ValueOf = (name) => agentValues[name] ?? (envFile[name] === undefined ? undefined : unescapeDollars(envFile[name]));
    const files = listCopiedFiles(config, valueOf);
    // The socket proxy judges the address alone, so a container that does not exist shows whether it lets a copy through. Nothing is copied.
    const copy = await read(['docker', 'cp', composePath, `${NO_SUCH_CONTAINER}:/file`]);
    // Compose copies nothing for an empty value.
    if (/\b403 Forbidden\b/i.test(copy.stderr) && files.some(({ value }) => value !== '')) return { refusal: COPY_REFUSED, outdated: [] };

    const missing = files.flatMap(({ variable, value }) => (variable !== undefined && value === undefined ? [variable] : []));
    // An included file can have an .env of its own next to it, which is not read here.
    const includesFiles = /^["']?include["']?\s*:/m.test(readFileSync(composePath, 'utf-8'));
    if (missing.length > 0 && !includesFiles) return { refusal: missingValuesMessage([...new Set(missing)]), outdated: [] };
    if (!compare || !/no such container/i.test(copy.stderr)) return { outdated: [] };

    const folder = mkdtempSync(join(agentEnv.TMPDIR, 'hlm-values-'));
    try {
      const result = await compareWithContainers(files, valueOf, includesFiles, folder);
      return { ...result, outdated: withDependents(result.outdated, config.services) };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`Failed to check the secrets and configs of ${stack}, so docker compose decides`);
    return { outdated: [] };
  }
}
