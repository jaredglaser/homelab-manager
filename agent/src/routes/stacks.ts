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
  type ProcessOutcome,
  type ProcessSpec,
  type SpawnFn,
  type SpawnResult,
} from '../lib/compose-run';
import { ComposeProgress } from '../lib/compose-progress';
import { isNotFromRegistry, zImageOrigin } from '../lib/docker-events-broadcaster';
import { downloadImages, logProgress } from '../lib/image-download';
import { createSseStream } from '../lib/sse-stream';
import { stackProcess, type DockerCommand, type StackProcess } from '../lib/stack-process';
import { IMAGE_BUILD_REFUSED, type ComposeAction, type ComposeCancelFrame, type ComposePhase, type ComposeStartFrame } from '../types/protocol';
import { agentEnv } from '../env';
import {
  zAgentEnvFileCheck,
  zAgentStackCancelRequest,
  type AgentEnvFileCheck,
  type AgentStackCancelResponse,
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
const START_TIMEOUT_MS = 60_000;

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

type UncancelledOutcome = Exclude<ComposeFlowOutcome, { kind: 'cancelled' }>;

function outcomeToResponse(outcome: UncancelledOutcome, output: { stdout: string; stderr: string }): Response {
  if (outcome.kind === 'spawn_failed') {
    return Response.json(
      routeErrorBody('compose_spawn_failed', { detail: describeError(outcome.error) }),
      { status: 500 },
    );
  }
  return composeResultToResponse({ ...outcome.result, ...output }, outcome.timeoutMs);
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
      emit.event('start', { v: 1, runId: run.runId, action: meta.action, stack: meta.stack, progress: true } satisfies ComposeStartFrame);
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
  const { io, output } = createBufferedIO(spawn, `${meta.action} ${meta.stack}`);
  const outcome = await flow(io);
  if (outcome.kind === 'cancelled') throw new Error('A run without a stream has no id to cancel it by');
  return outcomeToResponse(outcome, { stdout: output.text('stdout'), stderr: output.text('stderr') });
}

async function execPhase(
  io: ComposeFlowIO,
  stack: string,
  phase: ComposePhase,
  label: string,
  run: () => Promise<ProcessOutcome>,
  timeoutMs?: number,
): Promise<UncancelledOutcome> {
  io.phase(phase, timeoutMs);
  try {
    return { kind: 'finished', phase, result: await run(), timeoutMs };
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
  timeoutMs?: number,
): ComposeFlow {
  return (io) => execPhase(io, stack, phase, label, () => io.run(spec, timeoutMs), timeoutMs);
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

/** Downloads the images of these services. `gaveUp` is set when it ended for a reason that says nothing about whether they exist. */
type ServiceDownload = (services: string[]) => Promise<{ result: ProcessOutcome; gaveUp: boolean }>;

/**
 * Stops a run before Docker changes anything when one of its services needs an image build. A service with `build:` needs
 * none when its image is on the host or can be downloaded. The runs also pass `--no-build`, but Compose then notices a
 * missing image only after it created the network and began to replace containers. When the check itself fails, the run goes on.
 * Returns null when the run can go on.
 */
async function checkImageBuild(
  io: ComposeFlowIO,
  stack: string,
  composePath: string,
  inStack: StackProcess,
  download: ServiceDownload,
  { service, timeoutMs }: { service?: string; timeoutMs?: number } = {},
): Promise<ComposeFlowOutcome | null> {
  const isMissing = async (image: string): Promise<boolean> => {
    const result = await io.runQuiet(inStack(['docker', 'image', 'inspect', '--', image]), PREPARE_TIMEOUT_MS);
    return result.exitCode !== 0 && /no such image/i.test(result.stderr);
  };
  const refuse = (images: string[]): ComposeFlowOutcome => {
    for (const image of images) io.log(`Image ${image} would have to be built.`);
    io.log(IMAGE_BUILD_REFUSED, 'stderr');
    return { kind: 'finished', phase: 'prepare', result: { exitCode: 1, timedOut: false } };
  };
  try {
    const config = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'config', '--format', 'json', ...(service ? [service] : [])]), PREPARE_TIMEOUT_MS);
    if (config.exitCode !== 0) return null;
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
    if (mustBuild.length > 0) return refuse(mustBuild);
    if (toDownload.length === 0) return null;

    io.phase('pull', timeoutMs);
    const { result, gaveUp } = await download(toDownload.map(({ name }) => name));
    if (gaveUp) return { kind: 'finished', phase: 'pull', timeoutMs, result };

    for (const { image } of toDownload) if (await isMissing(image)) mustBuild.push(image);
    return mustBuild.length > 0 ? refuse(mustBuild) : null;
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`Failed to look for images that ${stack} would have to build, so docker compose decides`);
    return null;
  }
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
      let remainingMs = timeoutMs;
      const download: ServiceDownload = async (services) => {
        const startedAt = performance.now();
        const pull = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'pull', '--', ...services]), timeoutMs);
        // Whole seconds, because the message of a timeout names the limit in seconds.
        remainingMs = Math.max(1000, timeoutMs - Math.ceil((performance.now() - startedAt) / 1000) * 1000);
        for (const line of `${pull.stdout}\n${pull.stderr}`.split('\n')) if (line.trim()) io.log(line);
        return { result: pull, gaveUp: pull.timedOut };
      };
      const refused = subcommand === 'start'
        ? await checkImageBuild(io, parsed.stack, composePath, inStack, download, { timeoutMs, service: parsed.scope === 'service' ? parsed.service : undefined })
        : null;
      return refused ?? await execPhase(io, parsed.stack, subcommand, `docker compose ${subcommand}`, () => io.run(spec, remainingMs), remainingMs);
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
  step: 'deploy' | 'forceRecreate' | 'update' | 'up',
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

function succeeded(outcome: UncancelledOutcome): boolean {
  return outcome.kind === 'finished' && outcome.result.exitCode === 0 && !outcome.result.timedOut && !outcome.result.readError;
}

function downloadServices(io: ComposeFlowIO, composePath: string, inStack: StackProcess): ServiceDownload {
  return async (services) => {
    const result = await downloadImages(io, inStack(['docker', 'compose', '--progress', 'json', '-f', composePath, 'pull', '--', ...services]));
    return { result, gaveUp: result.stuck === true || io.cancel.requested };
  };
}

/** The options of each `docker compose pull` to run, one after the other. */
type Pulls = [string[], ...string[][]];

function pullPhase(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess, pulls: Pulls): Promise<UncancelledOutcome> {
  const pull = (options: string[]) =>
    downloadImages(io, inStack(['docker', 'compose', '--progress', 'json', '-f', composePath, 'pull', '--ignore-buildable', ...options]));
  return execPhase(io, stack, 'pull', 'docker compose pull', async () => {
    const [first, ...others] = pulls;
    let outcome = await pull(first);
    for (const options of others) {
      if (outcome.exitCode !== 0 || outcome.readError) return outcome;
      const { outputIncomplete } = outcome;
      outcome = await pull(options);
      outcome.outputIncomplete ||= outputIncomplete;
    }
    return outcome;
  });
}

/**
 * Starts the stack. It has no time limit, because a container can take any time to stop or to become healthy.
 * It can be cancelled while it only waits for health checks, if `runningBefore` is known.
 */
async function upPhase(
  io: ComposeFlowIO,
  stack: string,
  composePath: string,
  inStack: StackProcess,
  runningBefore: Set<string> | null,
  options: string[] = [],
): Promise<ComposeFlowOutcome> {
  const waiting: { service?: string } = {};
  const up = async (upOptions: string[]) => {
    const progress = new ComposeProgress(Date.now, () => {
      if (io.cancel.requested) return;
      waiting.service = progress.awaitedContainers().map((container) => io.serviceOf(container)?.name)[0];
      io.cancel.setState(cancelStateOfUp(io, progress, runningBefore));
    });
    const outcome = await io.run(inStack(['docker', 'compose', '--progress', 'json', '-f', composePath, 'up', '-d', '--no-build', '--remove-orphans', ...upOptions]), undefined, progress);
    logProgress(io, progress);
    io.cancel.setState('starting');
    return outcome;
  };
  const outcome = await execPhase(io, stack, 'up', 'docker compose', async () => {
    const outcome = await up(options);
    if (outcome.exitCode !== 0 || outcome.readError || !(await hasUnstartedContainers(io, stack, composePath, inStack))) return outcome;
    io.log('A container was created but not started, probably by a deploy that was cut off. Starting it.');
    return await up([]);
  });
  if (!io.cancel.requested || succeeded(outcome)) return outcome;
  await startReplacedContainers(io, stack, composePath, inStack, runningBefore ?? new Set());
  return { kind: 'cancelled', waitedFor: waiting.service };
}

/**
 * A cancel starts the containers that ran before. An app whose migration has not finished must not start yet, so the
 * cancel is refused. An awaited container of an unknown service could be a migration.
 */
function cancelStateOfUp(io: ComposeFlowIO, progress: ComposeProgress, runningBefore: Set<string> | null): ComposeCancelFrame['state'] {
  const awaited = progress.awaitedContainers().map((container) => io.serviceOf(container));
  if (awaited.some((service) => service?.runsOnce)) return 'must_finish';
  if (awaited.length > 0 && !awaited.includes(undefined) && runningBefore !== null) {
    return io.servicesBehindRunOnce().some((service) => runningBefore.has(service)) ? 'must_finish' : 'possible';
  }
  return progress.replacesContainers ? 'replacing' : 'starting';
}

/** After this check, nothing can cancel the run until it waits for a health check. */
function startContainers(io: ComposeFlowIO, start: () => Promise<ComposeFlowOutcome>): Promise<ComposeFlowOutcome> {
  if (io.cancel.requested) return Promise.resolve({ kind: 'cancelled' });
  io.cancel.setState('starting');
  return start();
}

async function downloadThenStart(io: ComposeFlowIO, pull: Promise<UncancelledOutcome>, start: () => Promise<ComposeFlowOutcome>): Promise<ComposeFlowOutcome> {
  const downloaded = await pull;
  if (!io.cancel.requested && (downloaded.kind === 'spawn_failed' || !succeeded(downloaded))) return downloaded;
  const started = await startContainers(io, start);
  if (started.kind === 'finished' && downloaded.kind === 'finished' && downloaded.result.outputIncomplete) started.result.outputIncomplete = true;
  return started;
}

/**
 * When a deploy is cut off while it replaces a container, the next `up` succeeds but leaves the new container unstarted.
 * Only the `up` after that starts it. `--orphans=false` leaves out the services of a profile that is off.
 */
async function hasUnstartedContainers(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess): Promise<boolean> {
  const unstarted = await runCheck(io, stack, 'docker compose ps', inStack(['docker', 'compose', '-f', composePath, 'ps', '--all', '--status', 'created', '--orphans=false', '--quiet']));
  return unstarted !== null && unstarted.trim() !== '';
}

/** Returns the output, or null when the command failed. */
async function runCheck(io: ComposeFlowIO, stack: string, what: string, spec: ProcessSpec): Promise<string | null> {
  try {
    const result = await io.runQuiet(spec, PREPARE_TIMEOUT_MS);
    logPrepareFailure(io, 'up', stack, what, result, PREPARE_TIMEOUT_MS, console.error);
    return result.exitCode === 0 ? result.stdout : null;
  } catch (error) {
    console.error(`[up] Failed to run ${what} for ${stack}:`, describeError(error));
    return null;
  }
}

/** Names and services (as `project/service`) of every running container, or null when Docker does not say. */
async function findRunningContainers(io: ComposeFlowIO, stack: string, inStack: StackProcess): Promise<Set<string> | null> {
  const format = '{{.Names}} {{.Label "com.docker.compose.project"}}/{{.Label "com.docker.compose.service"}}';
  const result = await runCheck(io, stack, 'docker ps', inStack(['docker', 'ps', '--format', format]));
  return result === null ? null : new Set(result.split(/\s+/).filter((entry) => entry !== '' && entry !== '/'));
}

/**
 * `up` removes every container it replaces before it starts the first new one. It also stops those that `depends_on`
 * with `restart: true` ties to a replaced one. So while it waits for a container to become healthy, others that ran
 * before are off. This starts those.
 */
async function startReplacedContainers(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess, runningBefore: Set<string>): Promise<void> {
  const off = await runCheck(io, stack, 'docker compose ps', inStack([
    'docker', 'compose', '-f', composePath, 'ps', '--all', '--status', 'created', '--status', 'exited', '--orphans=false', '--format', '{{.Name}} {{.Project}}/{{.Service}}',
  ]));
  const toStart = (off ?? '').split('\n').map((line) => line.trim().split(' '))
    .filter((entries) => entries.some((entry) => runningBefore.has(entry)))
    .map(([name]) => name);
  // One that shares the network of another starts only after that one, and Docker starts them in the order given.
  for (let left = toStart; left.length > 0;) {
    const started = await startContainersByName(io, stack, inStack, left);
    for (const name of left.filter((name) => started.has(name))) io.log(`Container ${name} Started`);
    const stillOff = left.filter((name) => !started.has(name));
    if (stillOff.length === left.length) {
      io.log(`These containers could not be started again: ${stillOff.join(', ')}`);
      return;
    }
    left = stillOff;
  }
}

/** Returns the names Docker started, also when it could not start all of them. */
async function startContainersByName(io: ComposeFlowIO, stack: string, inStack: StackProcess, names: string[]): Promise<Set<string>> {
  try {
    const result = await io.runQuiet(inStack(['docker', 'start', ...names]), START_TIMEOUT_MS);
    logPrepareFailure(io, 'up', stack, `docker start ${names.join(' ')}`, result, START_TIMEOUT_MS, console.error);
    return new Set(result.stdout.split(/\s+/));
  } catch (error) {
    console.error(`[up] Failed to run docker start for ${stack}:`, describeError(error));
    return new Set();
  }
}

const zComposeConfig = z.object({
  services: z.record(z.string(), z.object({ image: z.string().optional(), build: z.unknown().optional(), pull_policy: z.string().optional() })).default({}),
});

/**
 * The pulls that download what `up` would download, each with its options. `--policy missing` is for services without a
 * `pull_policy`, which `pull` would otherwise check for a newer image. It would overrule `always`, `daily` and `never`,
 * so those get a pull of their own, in which Compose follows the policy.
 */
async function planDeployPulls(io: ComposeFlowIO, stack: string, composePath: string, inStack: StackProcess): Promise<Pulls> {
  const everything: Pulls = [['--policy', 'missing']];
  try {
    const config = await io.runQuiet(inStack(['docker', 'compose', '-f', composePath, 'config', '--format', 'json']), PREPARE_TIMEOUT_MS);
    logPrepareFailure(io, 'deploy', stack, 'docker compose config', config, PREPARE_TIMEOUT_MS, console.error);
    if (config.exitCode !== 0) return everything;
    const project: unknown = JSON.parse(config.stdout);
    io.expect(project);
    const services = Object.entries(zComposeConfig.parse(project).services);
    const own = services.filter(([, { pull_policy }]) => pull_policy !== undefined).map(([name]) => name);
    if (own.length === 0) return everything;
    const other = services.filter(([, { pull_policy }]) => pull_policy === undefined).map(([name]) => name);
    return other.length > 0 ? [['--policy', 'missing', '--', ...other], ['--', ...own]] : [['--', ...own]];
  } catch {
    // The error is left out because it can quote the config, which holds resolved secrets.
    console.error(`[deploy] Failed to read the pull policies of ${stack}, so only missing images are downloaded`);
    return everything;
  }
}

/**
 * Deploys a Docker Compose stack described in the request JSON and returns the deployment result. Missing images are
 * downloaded first, so a failed download changes no container.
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
    io.cancel.setState('possible');
    const refused = await checkImageBuild(io, parsed.stack, composePath, inStack, downloadServices(io, composePath, inStack));
    if (io.cancel.requested) return { kind: 'cancelled' };
    if (refused) return refused;
    const start = async () => {
      const runningBefore = await findRunningContainers(io, parsed.stack, inStack);
      if (parsed.forceRecreate) await prepareForceRecreate(io, parsed.composeContent, parsed.stack, stackDir, inStack);
      return await upPhase(io, parsed.stack, composePath, inStack, runningBefore, parsed.forceRecreate ? ['--force-recreate'] : []);
    };
    const pulls = await planDeployPulls(io, parsed.stack, composePath, inStack);
    return await downloadThenStart(io, pullPhase(io, parsed.stack, composePath, inStack, pulls), start);
  };
  return await respondToRun(request, registry, spawn, { action: 'deploy', stack: parsed.stack }, flow);
}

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
    const config = await read('docker compose config', ['docker', 'compose', '-f', composePath, 'config', '--format', 'json'], z.unknown(), console.error);
    io.expect(config);
    const services = config === null ? {} : zComposeConfig.parse(config).services;
    const pullable = Object.entries(services).flatMap(([service, { image, build }]) => (image && !build ? [{ service, image }] : []));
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
 * (e.g. `nginx:latest`) actually picks up new content; a failed pull aborts
 * before `up` runs so a partial image set is never applied. Images that did not come from a registry are left out.
 */
export async function handleStackUpdate(
  request: Request,
  stacksDir: string,
  spawn: SpawnFn = Bun.spawn,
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
    io.cancel.setState('possible');
    const refused = await checkImageBuild(io, parsed.stack, composePath, inStack, downloadServices(io, composePath, inStack));
    if (io.cancel.requested) return { kind: 'cancelled' };
    if (refused) return refused;
    const plan = await planPull(io, parsed.stack, composePath, inStack);
    for (const image of plan.notFromRegistry) io.log(`Skipped ${image}: it did not come from a registry.`);

    const start = async () => await upPhase(io, parsed.stack, composePath, inStack, await findRunningContainers(io, parsed.stack, inStack));
    if (plan.services?.length === 0) return await startContainers(io, start);
    return await downloadThenStart(io, pullPhase(io, parsed.stack, composePath, inStack, [plan.services ? ['--', ...plan.services] : []]), start);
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
    singlePhaseFlow(body.stack, 'down', 'docker compose', spec),
  );
}

/** Stops a deploy or an image update, unless it is replacing a container at this moment. */
export async function handleStackCancel(request: Request, registry: ComposeRunRegistry = composeRunRegistry): Promise<Response> {
  const body = zAgentStackCancelRequest.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return Response.json(routeErrorBody('invalid_request_body'), { status: 400 });
  const run = registry.get(body.data.runId);
  const outcome = !run || run.finishedAt !== null ? 'ended' : run.requestCancel();
  return Response.json({ outcome } satisfies AgentStackCancelResponse);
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
