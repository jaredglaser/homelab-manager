import { z } from 'zod';
import { Dirent, mkdirSync, existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative } from 'node:path';
import { routeErrorBody } from '../lib/error-body';
import {
  composeRunRegistry,
  createBufferedIO,
  describeError,
  runBuffered,
  type ComposeFlow,
  type ComposeFlowIO,
  type ComposeFlowOutcome,
  type ComposeRunRegistry,
  type ProcessSpec,
  type SpawnFn,
  type SpawnResult,
} from '../lib/compose-run';
import { checkCopiedValues } from '../lib/copied-values';
import { isNotFromRegistry, zImageOrigin } from '../lib/docker-events-broadcaster';
import { createSseStream } from '../lib/sse-stream';
import { stackProcess, type DockerCommand, type StackProcess } from '../lib/stack-process';
import { IMAGE_BUILD_REFUSED, type ComposeAction, type ComposePhase } from '../types/protocol';
import { agentEnv } from '../env';
import {
  zAgentEnvFileCheck,
  type AgentEnvFileCheck,
  type AgentStackResponse,
  type AgentStackComposeResponse,
  type AgentStackInventoryEntry,
  type AgentStackInventoryError,
  type AgentStackInventoryResponse,
} from '../types';

const VALID_STACK_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const VALID_SERVICE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MAX_COMPOSE_SIZE_BYTES = 1_048_576; // 1 MB
const MAX_ENV_SIZE_BYTES = 65_536; // 64 KB
const COMPOSE_TIMEOUT_MS = 300_000; // 5 minutes
// Pull duration depends on registry and network speed, so it gets a longer budget than `up`.
const PULL_TIMEOUT_MS = 600_000; // 10 minutes

/** Extract explicit `container_name` values from a compose YAML string. */
export function parseContainerNames(composeContent: string): string[] {
  const regex = /^\s*container_name:\s*["']?([^\s"'#]+)["']?/gm;
  const names: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(composeContent)) !== null) {
    names.push(match[1]);
  }
  return names;
}

/**
 * Validate a stack name and produce an HTTP 400 response when it is missing or invalid.
 *
 * @param name - The candidate stack name; must start with an alphanumeric character and may contain alphanumeric characters, hyphens, and underscores.
 * @returns An HTTP 400 `Response` with an error message when `name` is missing or does not match the allowed pattern, `null` if the name is valid.
 */
function validateStackName(name: string): Response | null {
  if (!name || !VALID_STACK_NAME.test(name)) {
    return Response.json(
      routeErrorBody('invalid_stack_name'),
      { status: 400 }
    );
  }
  return null;
}

function validateServiceName(name: string): Response | null {
  if (!name || !VALID_SERVICE_NAME.test(name)) {
    return Response.json(
      routeErrorBody('invalid_service_name'),
      { status: 400 }
    );
  }
  return null;
}

function computeHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function getComposePath(stacksDir: string, stackName: string): string {
  return join(stacksDir, stackName, 'docker-compose.yml');
}

function isContainedInDir(baseDir: string, targetDir: string): boolean {
  const base = resolve(baseDir);
  const target = resolve(targetDir);
  const rel = relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/');
}

type StackControlBody =
  | { stack: string; scope: 'stack' }
  | { stack: string; scope: 'service'; service: string };

async function parseStackControlBody(request: Request): Promise<StackControlBody | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Response.json(routeErrorBody('invalid_json', { detail }), { status: 400 });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return Response.json(routeErrorBody('invalid_request_body'), { status: 400 });
  }
  const b = body as Record<string, unknown>;

  if (typeof b.stack !== 'string' || !b.stack) {
    return Response.json(routeErrorBody('missing_stack_field'), { status: 400 });
  }
  const nameError = validateStackName(b.stack);
  if (nameError) return nameError;

  if (b.scope === 'stack') {
    return { stack: b.stack, scope: 'stack' };
  }
  if (b.scope === 'service') {
    if (typeof b.service !== 'string' || !b.service) {
      return Response.json(routeErrorBody('missing_service_field'), { status: 400 });
    }
    const serviceError = validateServiceName(b.service);
    if (serviceError) return serviceError;
    return { stack: b.stack, scope: 'service', service: b.service };
  }
  return Response.json(routeErrorBody('invalid_scope'), { status: 400 });
}

const PREPARE_TIMEOUT_MS = 15_000;
const PREPARE_RM_TIMEOUT_MS = 10_000;

/** True when the Accept header lists text/event-stream itself. `*` and `text/*` keep the JSON answer. */
export function wantsEventStream(request: Request): boolean {
  return (request.headers.get('accept') ?? '').split(',').some((range) => {
    const [type, ...params] = range.split(';').map((part) => part.trim().toLowerCase());
    if (type !== 'text/event-stream') return false;
    const q = params.find((param) => param.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  });
}

interface RunMeta {
  action: ComposeAction;
  stack: string;
}

function outcomeToResponse(outcome: ComposeFlowOutcome): Response {
  if (outcome.kind === 'spawn_failed') {
    return Response.json(
      routeErrorBody('compose_spawn_failed', { detail: describeError(outcome.error) }),
      { status: 500 },
    );
  }
  return composeResultToResponse(outcome.result, outcome.timeoutMs);
}

function streamRun(
  request: Request,
  registry: ComposeRunRegistry,
  spawn: SpawnFn,
  meta: RunMeta,
  flow: ComposeFlow,
): Response {
  const run = registry.create(meta.action, meta.stack);
  const response = createSseStream(request, {
    onStart: (emit) => {
      emit.event('start', { v: 1, runId: run.runId, action: meta.action, stack: meta.stack });
      return run.subscribe((frame) => {
        emit.event(frame.event, frame.data);
        if (frame.event === 'result') emit.close();
      });
    },
  });
  run.start(flow, spawn);
  return response;
}

async function respondToRun(
  request: Request,
  registry: ComposeRunRegistry,
  spawn: SpawnFn,
  meta: RunMeta,
  flow: ComposeFlow,
): Promise<Response> {
  if (wantsEventStream(request)) return streamRun(request, registry, spawn, meta, flow);
  return outcomeToResponse(await flow(createBufferedIO(spawn, `${meta.action} ${meta.stack}`)));
}

async function execPhase(
  io: ComposeFlowIO,
  stack: string,
  phase: ComposePhase,
  label: string,
  spec: ProcessSpec,
  timeoutMs: number,
): Promise<ComposeFlowOutcome> {
  io.phase(phase, timeoutMs);
  try {
    return { kind: 'finished', phase, result: await io.run(spec, timeoutMs), timeoutMs };
  } catch (error) {
    console.error(`Failed to execute ${label} for ${stack}${io.runId ? ` (run ${io.runId})` : ''}:`, error);
    return { kind: 'spawn_failed', phase, error };
  }
}

function singlePhaseFlow(
  stack: string,
  phase: ComposePhase,
  label: string,
  spec: ProcessSpec,
  timeoutMs: number,
): ComposeFlow {
  return (io) => execPhase(io, stack, phase, label, spec, timeoutMs);
}

const zBuildConfig = z.object({
  name: z.string(),
  services: z.record(z.string(), z.object({
    image: z.string().optional(),
    build: z.unknown().optional(),
    pull_policy: z.string().optional(),
    scale: z.number().optional(),
    deploy: z.object({ replicas: z.number().optional() }).nullish(),
  })).default({}),
});

interface ImageBuildCheck {
  /** Set when the run has to stop here. */
  outcome?: ComposeFlowOutcome;
  /** What the downloads of the check left of the time limit, for the step after it. */
  remainingMs: number;
}

/**
 * Stops a run before Docker changes anything when one of its services needs an image build. A service with `build:` needs
 * none when its image is on the host or can be downloaded. The runs also pass `--no-build`, but Compose then notices a
 * missing image only after it created the network and began to replace containers. When the check itself fails, the run goes on.
 */
async function checkImageBuild(
  io: ComposeFlowIO,
  stack: string,
  composePath: string,
  inStack: StackProcess,
  timeoutMs: number,
  service?: string,
): Promise<ImageBuildCheck> {
  const isMissing = async (image: string): Promise<boolean> => {
    const result = await io.runQuiet(inStack(['docker', 'image', 'inspect', '--', image]), PREPARE_TIMEOUT_MS);
    return result.exitCode !== 0 && /no such image/i.test(result.stderr);
  };
  const refuse = (images: string[], remainingMs: number): ImageBuildCheck => {
    for (const image of images) io.log(`Image ${image} would have to be built.`);
    return { outcome: refusedRun(io, IMAGE_BUILD_REFUSED, timeoutMs), remainingMs };
  };
  let remainingMs = timeoutMs;
  try {
    const config = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'config', '--format', 'json', ...(service ? [service] : [])]), PREPARE_TIMEOUT_MS);
    if (config.exitCode !== 0) return { remainingMs };
    const { name: project, services } = zBuildConfig.parse(JSON.parse(config.stdout));

    const mustBuild: string[] = [];
    const toDownload: { name: string; image: string }[] = [];
    for (const [name, { image, build, pull_policy, scale, deploy }] of Object.entries(services)) {
      if (!build || (scale ?? deploy?.replicas) === 0) continue;
      const imageName = image ?? `${project}-${name}`;
      if (pull_policy !== 'build' && !(await isMissing(imageName))) continue;
      if (image && pull_policy !== 'build' && pull_policy !== 'never') toDownload.push({ name, image });
      else mustBuild.push(imageName);
    }
    if (mustBuild.length > 0) return refuse(mustBuild, remainingMs);
    if (toDownload.length === 0) return { remainingMs };

    io.phase('pull', timeoutMs);
    const startedAt = performance.now();
    const pull = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'pull', '--', ...toDownload.map(({ name }) => name)]), timeoutMs);
    remainingMs = timeLeft(timeoutMs, startedAt);
    for (const line of `${pull.stdout}\n${pull.stderr}`.split('\n')) if (line.trim()) io.log(line);
    if (pull.timedOut) return { outcome: { kind: 'finished', phase: 'pull', timeoutMs, result: pull }, remainingMs };

    for (const { image } of toDownload) if (await isMissing(image)) mustBuild.push(image);
    return mustBuild.length > 0 ? refuse(mustBuild, remainingMs) : { remainingMs };
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`Failed to look for images that ${stack} would have to build, so docker compose decides`);
    return { remainingMs };
  }
}

/** In whole seconds, because the message of a timeout names the limit in seconds. */
function timeLeft(timeoutMs: number, startedAt: number): number {
  return Math.max(1000, timeoutMs - Math.ceil((performance.now() - startedAt) / 1000) * 1000);
}

function succeeded(outcome: ComposeFlowOutcome): outcome is ComposeFlowOutcome & { kind: 'finished' } {
  return outcome.kind === 'finished' && !outcome.result.timedOut && outcome.result.exitCode === 0 && !outcome.result.readError;
}

/** Runs the second step only when the first one succeeded. */
async function inTurn(first: ComposeFlowOutcome, second: () => Promise<ComposeFlowOutcome>): Promise<ComposeFlowOutcome> {
  return succeeded(first) ? withOutputOf(first, await second()) : first;
}

function withOutputOf(first: ComposeFlowOutcome & { kind: 'finished' }, last: ComposeFlowOutcome): ComposeFlowOutcome {
  if (last.kind === 'spawn_failed') return last;
  const outputIncomplete = first.result.outputIncomplete || last.result.outputIncomplete;
  return {
    ...last,
    result: {
      ...last.result,
      ...(outputIncomplete ? { outputIncomplete } : {}),
      stdout: first.result.stdout + last.result.stdout,
      stderr: first.result.stderr + last.result.stderr,
    },
  };
}

/**
 * Starts the stack and replaces the containers of the `outdated` services, which Compose would leave alone. Those go first:
 * a service that shares the network of a replaced container has to be replaced too, which the second command does.
 * The first one fails when a service takes over a port or a name that another service still holds. The second one replaces
 * that other service as well, so its result counts. It also succeeds when Docker could not create the new container and the
 * old one still runs with the old value, so then the result of the first one counts.
 */
async function startStack(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess, timeoutMs: number, outdated: string[], options: string[] = []): Promise<ComposeFlowOutcome> {
  const startedAt = performance.now();
  const up = (limitMs: number, ...more: string[]) =>
    execPhase(io, stack, 'up', 'docker compose', inStack(['docker', 'compose', '-f', composePath, 'up', '-d', '--no-build', '--remove-orphans', ...more]), limitMs);
  if (outdated.length === 0) return await up(timeoutMs, ...options);
  const listContainers = async () => {
    const listed = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'ps', '--all', '--quiet', ...outdated]), PREPARE_TIMEOUT_MS);
    return listed.stdout.split('\n').filter(Boolean);
  };
  const before = await listContainers();
  const first = await up(timeoutMs, '--force-recreate', ...outdated);
  if (first.kind !== 'finished' || first.result.timedOut || first.result.readError) return first;
  if (first.result.exitCode !== 0) io.log('These services could not be started alone, so the whole stack is started now.');
  const last = withOutputOf(first, await up(timeLeft(timeoutMs, startedAt)));
  if (first.result.exitCode === 0 || !succeeded(last)) return last;
  const after = await listContainers();
  return before.some((id) => after.includes(id)) ? first : last;
}

/** The result of a run that stops here, with the reason as its last line. */
function refusedRun(io: ComposeFlowIO, reason: string, timeoutMs: number): ComposeFlowOutcome {
  return { kind: 'finished', phase: 'prepare', timeoutMs, result: io.refuse(reason) };
}

async function runComposeControl(
  subcommand: 'start' | 'stop' | 'restart',
  request: Request,
  parsed: StackControlBody,
  stacksDir: string,
  spawn: SpawnFn,
  timeoutMs: number,
  registry: ComposeRunRegistry,
): Promise<Response> {
  const stackDir = join(stacksDir, parsed.stack);
  if (!isContainedInDir(stacksDir, stackDir)) {
    return Response.json(routeErrorBody('invalid_stack_path'), { status: 400 });
  }
  const composePath = join(stackDir, 'docker-compose.yml');
  if (!existsSync(composePath)) {
    return Response.json(routeErrorBody('stack_not_found', { stack: parsed.stack }), { status: 404 });
  }

  const cmdArgs = subcommand === 'start' ? ['up', '-d', '--no-build'] : [subcommand];
  if (parsed.scope === 'service') cmdArgs.push(parsed.service);

  const inStack = await stackProcess(parsed.stack, stackDir, spawn);
  const spec = inStack(['docker', 'compose', '-f', composePath, ...cmdArgs]);
  return await respondToRun(
    request,
    registry,
    spawn,
    { action: subcommand, stack: parsed.stack },
    async (io) => {
      const service = parsed.scope === 'service' ? parsed.service : undefined;
      const { refusal }: { refusal?: string } = subcommand === 'start' ? await checkCopiedValues(io, parsed.stack, stackDir, composePath, inStack, { service, compare: false }) : {};
      if (refusal) return refusedRun(io, refusal, timeoutMs);
      const check: ImageBuildCheck = subcommand === 'start'
        ? await checkImageBuild(io, parsed.stack, composePath, inStack, timeoutMs, service)
        : { remainingMs: timeoutMs };
      return check.outcome ?? await execPhase(io, parsed.stack, subcommand, `docker compose ${subcommand}`, spec, check.remainingMs);
    },
  );
}

interface DeployBody {
  stack: string;
  composeContent: string;
  envContent?: string;
  envFileCheck?: AgentEnvFileCheck;
  forceRecreate?: boolean;
}

/**
 * Validate the deploy request payload and return the parsed body, or an error Response.
 */
async function parseDeployBody(
  request: Request
): Promise<DeployBody | Response> {
  let body: { stack?: string; composeContent?: string; envContent?: string; envFileCheck?: unknown; forceRecreate?: boolean };
  try {
    const parsed = await request.json();
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return Response.json(routeErrorBody('invalid_request_body'), { status: 400 });
    }
    body = parsed;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Response.json(routeErrorBody('invalid_json', { detail }), { status: 400 });
  }

  if (!body.stack || !body.composeContent) {
    return Response.json(routeErrorBody('missing_deploy_fields'), { status: 400 });
  }

  if (typeof body.stack !== 'string' || typeof body.composeContent !== 'string') {
    return Response.json(routeErrorBody('invalid_deploy_fields'), { status: 400 });
  }

  if (body.envContent !== undefined && typeof body.envContent !== 'string') {
    return Response.json(routeErrorBody('invalid_env_content'), { status: 400 });
  }
  const envFileCheck = zAgentEnvFileCheck.optional().safeParse(body.envFileCheck);
  if (!envFileCheck.success) {
    return Response.json(routeErrorBody('invalid_env_content'), { status: 400 });
  }

  if (body.forceRecreate !== undefined && typeof body.forceRecreate !== 'boolean') {
    return Response.json(routeErrorBody('invalid_force_recreate'), { status: 400 });
  }

  if (Buffer.byteLength(body.composeContent) > MAX_COMPOSE_SIZE_BYTES) {
    return Response.json(routeErrorBody('compose_too_large'), { status: 413 });
  }
  if (body.envContent && Buffer.byteLength(body.envContent) > MAX_ENV_SIZE_BYTES) {
    return Response.json(routeErrorBody('env_too_large'), { status: 413 });
  }

  const nameError = validateStackName(body.stack);
  if (nameError) return nameError;

  return {
    stack: body.stack,
    composeContent: body.composeContent,
    envContent: body.envContent,
    envFileCheck: envFileCheck.data,
    forceRecreate: body.forceRecreate,
  };
}

const COMPOSE_FILE_MODE = 0o644;
// .env holds decrypted stack secrets; restrict it to the agent user only.
const ENV_FILE_MODE = 0o600;

/**
 * Write a file with an explicit mode. The mode option of writeFileSync only
 * applies when the file is created, so chmod afterwards to also fix
 * permissions on files that already exist from earlier deploys.
 */
function writeFileWithMode(path: string, content: string, mode: number): void {
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
}

function hasForeignEnvFile(envPath: string, check: AgentEnvFileCheck | undefined): boolean {
  if (!check || !lstatSync(envPath, { throwIfNoEntry: false })) return false;
  // The .env can be a link to a place on the host that the agent's container does not see.
  if (!existsSync(envPath)) return true;
  try {
    return !check.sentHashes.includes(computeHash(readFileSync(envPath)));
  } catch (error) {
    if (check.hasValues) return true;
    // docker compose could not read the file either, and a forced recreate would remove the containers before it fails.
    throw error;
  }
}

/**
 * Write compose and optional .env files into the stack directory. An .env file the manager did not write is never
 * changed: without values to write it stays and docker compose reads it, and with values nothing is written at all.
 *
 * @returns An error Response when the files were not written.
 */
function writeStackFiles(stackDir: string, { stack, composeContent, envContent, envFileCheck }: DeployBody): Response | null {
  const envPath = join(stackDir, '.env');
  try {
    const foreignEnvFile = hasForeignEnvFile(envPath, envFileCheck);
    if (foreignEnvFile && envFileCheck?.hasValues) {
      return Response.json(routeErrorBody('foreign_env_file'), { status: 409 });
    }
    mkdirSync(stackDir, { recursive: true });
    writeFileWithMode(join(stackDir, 'docker-compose.yml'), composeContent, COMPOSE_FILE_MODE);
    if (foreignEnvFile) return null;
    if (envContent) {
      writeFileWithMode(envPath, envContent, ENV_FILE_MODE);
    } else if (existsSync(envPath)) {
      unlinkSync(envPath);
    }
    return null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Failed to write stack files for ${stack}:`, error);
    return Response.json(routeErrorBody('stack_write_failed', { detail: msg }), { status: 500 });
  }
}

/**
 * Convert a SpawnResult into an appropriate HTTP Response.
 *
 * @param timeoutMs - The timeout budget the caller actually ran the process with, used to word the timeout message.
 */
function composeResultToResponse(result: SpawnResult, timeoutMs: number = COMPOSE_TIMEOUT_MS): Response {
  if (result.timedOut) {
    return Response.json(
      { status: 'failed', exitCode: result.exitCode, stderr: `Process timed out after ${timeoutMs / 1000}s. ${result.stderr}`.trim(), stdout: result.stdout } satisfies AgentStackResponse,
      { status: 500 }
    );
  }

  if (result.exitCode !== 0) {
    return Response.json(
      { status: 'failed', exitCode: result.exitCode, stderr: result.stderr, stdout: result.stdout } satisfies AgentStackResponse,
      { status: 500 }
    );
  }

  return Response.json({ status: 'success', stdout: result.stdout, stderr: result.stderr } satisfies AgentStackResponse);
}

function logPrepareFailure(
  io: ComposeFlowIO,
  step: 'forceRecreate' | 'update',
  stack: string,
  what: string,
  result: SpawnResult,
  timeoutMs: number,
  log: (message: string) => void,
): void {
  if (result.timedOut) {
    console.error(`[${step}] ${what} for ${stack}${io.runId ? ` (run ${io.runId})` : ''} timed out after ${timeoutMs}ms`);
  } else if (result.exitCode !== 0) {
    log(`[${step}] ${what} for ${stack}${io.runId ? ` (run ${io.runId})` : ''} exited with ${String(result.exitCode)}`);
  }
}

async function prepareForceRecreate(
  io: ComposeFlowIO,
  composeContent: string,
  stack: string,
  stackDir: string,
  inStack: StackProcess,
): Promise<void> {
  io.phase('prepare');
  // When force recreate is enabled, remove any containers with explicit
  // container_name values that might conflict: they could belong to a
  // different compose project so `docker compose down` won't touch them.
  // Resolve env-var interpolations in the compose file (e.g. ${APP_NAME}-web)
  // so that `docker rm -f` targets the actual running container name rather
  // than the literal placeholder string.
  let resolvedContent = composeContent;
  const tmpDir = agentEnv.TMPDIR;
  const tmpFile = `${tmpDir}/compose-${Date.now()}.yml`;
  try {
    await Bun.write(tmpFile, composeContent);
    // Compose looks for .env in the project directory, which is otherwise the folder of the temporary file.
    const configCommand = inStack(['docker', 'compose', '--file', tmpFile, '--project-directory', stackDir, 'config']);
    const configResult = await io.runQuiet(configCommand, PREPARE_TIMEOUT_MS);
    if (configResult.exitCode === 0 && configResult.stdout.trim()) {
      resolvedContent = configResult.stdout;
    } else {
      logPrepareFailure(io, 'forceRecreate', stack, 'docker compose config', configResult, PREPARE_TIMEOUT_MS, console.error);
    }
  } catch (err) {
    console.error(`[forceRecreate] Failed to resolve compose variables for ${stack}, falling back to raw content:`, err instanceof Error ? err.message : String(err));
  } finally {
    try { unlinkSync(tmpFile); } catch (unlinkErr) {
      console.info(`[forceRecreate] Failed to remove tmp file ${tmpFile}:`, unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr));
    }
  }
  const namedContainers = parseContainerNames(resolvedContent);
  for (const name of namedContainers) {
    try {
      const rmResult = await io.runQuiet(inStack(['docker', 'rm', '-f', name]), PREPARE_RM_TIMEOUT_MS);
      logPrepareFailure(io, 'forceRecreate', stack, `docker rm -f ${name}`, rmResult, PREPARE_RM_TIMEOUT_MS, console.info);
    } catch (err) {
      console.error(`[forceRecreate] Failed to run docker rm for '${name}':`, err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * Deploys a Docker Compose stack described in the request JSON and returns the deployment result.
 *
 * Expects a JSON body with `stack` (name) and `composeContent` (docker-compose YAML); `envContent` is optional.
 *
 * @param stacksDir - Filesystem directory under which per-stack directories are created
 * @param spawn - Optional process spawn function override (defaults to Bun.spawn)
 * @returns A Response whose JSON body indicates the outcome:
 * - HTTP 200: `{ status: "success", stdout, stderr }`
 * - HTTP 400: `{ error }` for invalid JSON, missing fields, or invalid stack name
 * - HTTP 409: `{ error }` if there are variables to write and the folder has an `.env` file the manager did not write
 * - HTTP 413: `{ error }` if `composeContent` exceeds 1 MB or `envContent` exceeds 64 KB
 * - HTTP 500: `{ status: "failed", exitCode, stdout, stderr }` for process failures, or `{ error }` for write/spawn failures
 */
export async function handleStackDeploy(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  const parsed = await parseDeployBody(request);
  if (parsed instanceof Response) return parsed;

  const stackDir = join(stacksDir, parsed.stack);
  if (!isContainedInDir(stacksDir, stackDir)) {
    return Response.json(routeErrorBody('invalid_stack_path'), { status: 400 });
  }

  const writeError = writeStackFiles(stackDir, parsed);
  if (writeError) return writeError;

  const composePath = join(stackDir, 'docker-compose.yml');
  const inStack = await stackProcess(parsed.stack, stackDir, spawn);

  const flow: ComposeFlow = async (io) => {
    const { refusal, outdated } = await checkCopiedValues(io, parsed.stack, stackDir, composePath, inStack, { compare: !parsed.forceRecreate });
    if (refusal) return refusedRun(io, refusal, timeoutMs);
    const { outcome, remainingMs } = await checkImageBuild(io, parsed.stack, composePath, inStack, timeoutMs);
    if (outcome) return outcome;
    if (parsed.forceRecreate) await prepareForceRecreate(io, parsed.composeContent, parsed.stack, stackDir, inStack);
    return await startStack(io, parsed.stack, composePath, inStack, remainingMs, outdated, parsed.forceRecreate ? ['--force-recreate'] : []);
  };
  return await respondToRun(request, registry, spawn, { action: 'deploy', stack: parsed.stack }, flow);
}

const zComposeConfig = z.object({
  services: z.record(z.string(), z.object({ image: z.string().optional(), build: z.unknown().optional() })).default({}),
});

interface PullPlan {
  /** Null pulls every service. An empty list must run no pull at all, since Compose pulls everything when no service is named. */
  services: string[] | null;
  notFromRegistry: string[];
}

const PULL_EVERYTHING: PullPlan = { services: null, notFromRegistry: [] };

async function planPull(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess): Promise<PullPlan> {
  const read = async <T>(what: string, cmd: DockerCommand, schema: z.ZodType<T>, log: (message: string) => void): Promise<T | null> => {
    const result = await io.runQuiet(inStack(cmd), PREPARE_TIMEOUT_MS);
    logPrepareFailure(io, 'update', stack, what, result, PREPARE_TIMEOUT_MS, log);
    return result.exitCode === 0 ? schema.parse(JSON.parse(result.stdout)) : null;
  };
  try {
    const config = await read('docker compose config', ['docker', 'compose', '-f', composePath, 'config', '--format', 'json'], zComposeConfig, console.error);
    const pullable = Object.entries(config?.services ?? {}).flatMap(([service, { image, build }]) => (image && !build ? [{ service, image }] : []));
    const images = [...new Set(pullable.map(({ image }) => image))];
    const inspected = await Promise.all(images.map((image) =>
      read(`docker image inspect ${image}`, ['docker', 'image', 'inspect', '--', image], z.tuple([zImageOrigin]), console.info)));
    const notFromRegistry = images.filter((image, index) => isNotFromRegistry(image, inspected[index]?.[0] ?? {}));
    if (notFromRegistry.length === 0) return PULL_EVERYTHING;
    return { services: pullable.filter(({ image }) => !notFromRegistry.includes(image)).map(({ service }) => service), notFromRegistry };
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`[update] Failed to look for images that did not come from a registry before updating ${stack}, so every service is pulled`);
    return PULL_EVERYTHING;
  }
}

/**
 * Updates a Docker Compose stack by pulling fresh images and recreating changed services.
 *
 * Unlike {@link handleStackDeploy}, this always pulls first so a same-tag image refresh
 * (e.g. `nginx:latest`) actually picks up new content; a failed or timed-out pull aborts
 * before `up` runs so a partial image set is never applied. Images that did not come from a registry are left out.
 *
 * @param pullTimeoutMs - Timeout budget for the pull step.
 * @param timeoutMs - Timeout budget for the `up` step.
 */
export async function handleStackUpdate(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  pullTimeoutMs: number = PULL_TIMEOUT_MS,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  const parsed = await parseDeployBody(request);
  if (parsed instanceof Response) return parsed;

  const stackDir = join(stacksDir, parsed.stack);
  if (!isContainedInDir(stacksDir, stackDir)) {
    return Response.json(routeErrorBody('invalid_stack_path'), { status: 400 });
  }

  const writeError = writeStackFiles(stackDir, parsed);
  if (writeError) return writeError;

  const composePath = join(stackDir, 'docker-compose.yml');
  const inStack = await stackProcess(parsed.stack, stackDir, spawn);

  const flow: ComposeFlow = async (io) => {
    const { refusal, outdated } = await checkCopiedValues(io, parsed.stack, stackDir, composePath, inStack, { compare: true });
    if (refusal) return refusedRun(io, refusal, pullTimeoutMs);
    const { outcome, remainingMs } = await checkImageBuild(io, parsed.stack, composePath, inStack, pullTimeoutMs);
    if (outcome) return outcome;
    const plan = await planPull(io, parsed.stack, composePath, inStack);
    for (const image of plan.notFromRegistry) io.log(`Skipped ${image}: it did not come from a registry.`);

    const start = () => startStack(io, parsed.stack, composePath, inStack, timeoutMs, outdated);
    if (plan.services?.length === 0) return await start();
    const pull = await execPhase(io, parsed.stack, 'pull', 'docker compose pull', inStack(
      ['docker', 'compose', '-f', composePath, 'pull', '--ignore-buildable', ...(plan.services ? ['--', ...plan.services] : [])],
    ), remainingMs);
    return await inTurn(pull, start);
  };
  return await respondToRun(request, registry, spawn, { action: 'update', stack: parsed.stack }, flow);
}

/**
 * Tear down a Docker Compose stack identified in the request body by running `docker compose down`.
 *
 * Expects a JSON body with a `stack` field. Returns a 400 response for invalid JSON or a missing `stack` field, a 404 response if the stack's docker-compose.yml is not found, and a 500 response with execution details if the compose command fails.
 *
 * @param stacksDir - Filesystem directory under which stack subdirectories (each containing a docker-compose.yml) are located
 * @param spawn - Optional process spawn function used to invoke the compose command
 * @returns On success, a JSON response with `{ status: "success", stdout, stderr }`. On failure due to the compose command, a JSON response with `{ status: "failed", exitCode, stdout, stderr }`. Error responses for bad input or missing stack use appropriate HTTP status codes and an `error` message.
 */
export async function handleStackTeardown(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  let body: { stack?: string };
  try {
    body = await request.json();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return Response.json(routeErrorBody('invalid_json', { detail }), { status: 400 });
  }

  if (!body.stack) {
    return Response.json(
      routeErrorBody('missing_stack_field'),
      { status: 400 }
    );
  }

  const nameError = validateStackName(body.stack);
  if (nameError) return nameError;

  const stackDir = join(stacksDir, body.stack);
  if (!isContainedInDir(stacksDir, stackDir)) {
    return Response.json(routeErrorBody('invalid_stack_path'), { status: 400 });
  }
  const composePath = join(stackDir, 'docker-compose.yml');

  if (!existsSync(composePath)) {
    return Response.json(
      routeErrorBody('stack_not_found', { stack: body.stack }),
      { status: 404 }
    );
  }

  const spec = (await stackProcess(body.stack, stackDir, spawn))(['docker', 'compose', '-f', composePath, 'down']);
  return await respondToRun(
    request,
    registry,
    spawn,
    { action: 'teardown', stack: body.stack },
    singlePhaseFlow(body.stack, 'down', 'docker compose', spec, timeoutMs),
  );
}

export async function handleStackRestart(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  const parsed = await parseStackControlBody(request);
  if (parsed instanceof Response) return parsed;
  return runComposeControl('restart', request, parsed, stacksDir, spawn, timeoutMs, registry);
}

export async function handleStackStart(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  const parsed = await parseStackControlBody(request);
  if (parsed instanceof Response) return parsed;
  return runComposeControl('start', request, parsed, stacksDir, spawn, timeoutMs, registry);
}

export async function handleStackStop(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs: number = COMPOSE_TIMEOUT_MS,
  registry: ComposeRunRegistry = composeRunRegistry,
): Promise<Response> {
  const parsed = await parseStackControlBody(request);
  if (parsed instanceof Response) return parsed;
  return runComposeControl('stop', request, parsed, stacksDir, spawn, timeoutMs, registry);
}

/**
 * Parse Docker Compose ps output, handling both JSON array and NDJSON formats.
 */
function parseComposeOutput(output: string, stackName: string): { containers: unknown[]; error?: string } {
  const trimmed = output.trim();
  if (!trimmed) return { containers: [] };

  try {
    const parsed = JSON.parse(trimmed);
    return { containers: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    // JSON array parse failed, trying NDJSON (Docker outputs vary by version)
  }

  try {
    const containers = trimmed.split('\n')
      .filter(line => line.trim())
      .map(line => JSON.parse(line));
    return { containers };
  } catch (parseError) {
    console.error(`Failed to parse docker compose ps output for ${stackName}:`, parseError);
    return { containers: [], error: 'Failed to parse status output' };
  }
}

/**
 * Collect status for a single stack by running `docker compose ps`.
 */
async function collectStackStatus(
  stacksDir: string,
  stackName: string,
  spawn: SpawnFn,
  timeoutMs?: number,
): Promise<{ name: string; containers: unknown[]; error?: string }> {
  const stackDir = join(stacksDir, stackName);
  const composePath = join(stackDir, 'docker-compose.yml');

  const effectiveMs = timeoutMs ?? COMPOSE_TIMEOUT_MS;
  const spec = (await stackProcess(stackName, stackDir, spawn))(['docker', 'compose', '-f', composePath, 'ps', '--format', 'json']);
  const result = await runBuffered(spawn, spec, effectiveMs);

  if (result.timedOut) {
    console.error(`docker compose ps timed out for ${stackName}`);
    return { name: stackName, containers: [], error: `Process timed out after ${effectiveMs / 1000}s` };
  }

  if (result.exitCode !== 0) {
    console.error(`docker compose ps failed for ${stackName} (exit ${result.exitCode}): ${result.stderr}`);
    return { name: stackName, containers: [], error: result.stderr.trim() || `Exit code ${result.exitCode}` };
  }

  const { containers, error } = parseComposeOutput(result.stdout, stackName);
  return { name: stackName, containers, ...(error ? { error } : {}) };
}

/**
 * Collects status information for all Docker Compose stacks found in a directory.
 *
 * @param stacksDir - Path to the directory containing stack subdirectories (each expected to include a `docker-compose.yml`).
 * @param spawn - Optional process spawn function used to run Docker Compose commands; defaults to Bun.spawn.
 * @returns A Response whose JSON body is `{ stacks, hasErrors? }` where `stacks` is an array of objects
 *   each containing `name`, `containers` (parsed from `docker compose ps`; empty on error),
 *   and optionally `error` (a string describing why status retrieval failed).
 *   `hasErrors` is `true` when any stack encountered an error.
 */
export async function handleStackStatus(
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
  timeoutMs?: number,
): Promise<Response> {
  if (!existsSync(stacksDir)) {
    return Response.json({ stacks: [] });
  }

  let entries;
  try {
    entries = readdirSync(stacksDir, { withFileTypes: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read stacks directory '${stacksDir}':`, err);
    return Response.json(routeErrorBody('stacks_dir_unreadable', { detail: msg }), { status: 500 });
  }

  const stackDirs = entries.filter(
    (entry) => entry.isDirectory() && VALID_STACK_NAME.test(entry.name) && existsSync(join(stacksDir, entry.name, 'docker-compose.yml'))
  );

  const results = await Promise.allSettled(
    stackDirs.map(async (entry) => {
      try {
        return await collectStackStatus(stacksDir, entry.name, spawn, timeoutMs);
      } catch (spawnError) {
        console.error(`Failed to get status for stack ${entry.name}:`, spawnError);
        const error = spawnError instanceof Error ? spawnError.message : String(spawnError);
        return { name: entry.name, containers: [] as unknown[], error };
      }
    })
  );

  const stacks = results.map((r, i) =>
    r.status === 'fulfilled'
      ? r.value
      : { name: stackDirs[i].name, containers: [], error: String((r as PromiseRejectedResult).reason) }
  );
  const hasErrors = stacks.some(s => 'error' in s);

  return Response.json({ stacks, ...(hasErrors ? { hasErrors: true } : {}) });
}

export async function handleStackInventory(stacksDir: string): Promise<Response> {
  if (!existsSync(stacksDir)) {
    console.warn(`[stacks] configured stacks directory '${stacksDir}' does not exist; stack inventory will be empty`);
    return Response.json({ stacks: [] } satisfies AgentStackInventoryResponse);
  }

  let entries: Dirent[];
  try {
    entries = readdirSync(stacksDir, { withFileTypes: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read stacks directory '${stacksDir}':`, err);
    return Response.json(routeErrorBody('stacks_dir_unreadable', { detail: msg }), { status: 500 });
  }

  const stacks: AgentStackInventoryEntry[] = [];
  const errors: AgentStackInventoryError[] = [];
  const skippedNames: string[] = [];
  const missingComposeNames: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!VALID_STACK_NAME.test(entry.name)) {
      skippedNames.push(entry.name);
      continue;
    }
    const composePath = getComposePath(stacksDir, entry.name);
    // Only ENOENT means genuinely absent. Any other read failure is reported, never omitted:
    // absent from the inventory a stack is indistinguishable from a deleted one.
    let composeContent: string;
    try {
      composeContent = readFileSync(composePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        missingComposeNames.push(entry.name);
        continue;
      }
      console.error(`Failed to read compose file for stack '${entry.name}':`, err);
      errors.push({ name: entry.name, message: err instanceof Error ? err.message : String(err) });
      continue;
    }
    stacks.push({
      name: entry.name,
      hasComposeFile: true,
      composeHash: computeHash(composeContent),
    });
  }

  stacks.sort((a, b) => a.name.localeCompare(b.name));
  errors.sort((a, b) => a.name.localeCompare(b.name));

  if (skippedNames.length > 0) {
    console.info(`[stacks] inventory skipped ${skippedNames.length} directory name(s) failing stack name validation: ${skippedNames.join(', ')}`);
  }
  if (missingComposeNames.length > 0) {
    console.info(`[stacks] inventory skipped ${missingComposeNames.length} stack directory(ies) without a compose file: ${missingComposeNames.join(', ')}`);
  }

  return Response.json({ stacks, ...(errors.length > 0 ? { errors } : {}) } satisfies AgentStackInventoryResponse);
}

export async function handleGetStackCompose(request: Request, stacksDir: string): Promise<Response> {
  const stack = new URL(request.url).searchParams.get('stack') ?? '';
  const nameError = validateStackName(stack);
  if (nameError) return nameError;

  const composePath = getComposePath(stacksDir, stack);
  if (!existsSync(composePath)) {
    return Response.json(routeErrorBody('stack_not_found', { stack }), { status: 404 });
  }

  let composeContent: string;
  try {
    composeContent = readFileSync(composePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return Response.json(routeErrorBody('stack_not_found', { stack }), { status: 404 });
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to read compose file for stack '${stack}':`, err);
    return Response.json(routeErrorBody('compose_read_failed', { detail: msg }), { status: 500 });
  }
  return Response.json({
    stack,
    composeContent,
    composeHash: computeHash(composeContent),
  } satisfies AgentStackComposeResponse);
}
