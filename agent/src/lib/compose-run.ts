import type {
  ComposeAction,
  ComposeFrameEvent,
  ComposeLineFrame,
  ComposePhase,
  ComposeResultFrame,
  CancelBlock,
} from '../types/protocol';
import { ProgressSink, type ComposeProgress } from './compose-progress';
import { LineSplitter } from './line-splitter';
import { RunCancel } from './run-cancel';
import { RunProgress, type ComposeService } from './run-progress';
import { throttle } from './throttle';

export type SpawnFn = typeof Bun.spawn;

export interface ProcessSpec {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Aborting it stops the process the way a deadline does. */
  signal?: AbortSignal;
}

export interface SpawnResult {
  /** Null only when the process never reported an exit after being killed. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  readError?: string;
  /** Output was lost: the runner stopped waiting for a pipe that never closed. */
  outputIncomplete?: true;
}

const noop = (): void => undefined;

export type OutputStreamName = 'stdout' | 'stderr';

export interface OutputSink {
  write(stream: OutputStreamName, chunk: Uint8Array<ArrayBuffer>): void;
  end(stream: OutputStreamName): void;
}

export const MAX_STREAMED_BYTES = 8 * 1024 * 1024;
export const RETAINED_LINES = 100;
export const RUN_RETENTION_MS = 10 * 60_000;
export const MAX_RETAINED_RUNS = 20;
export const FRAME_OVERHEAD_BYTES = 96;
export const TAIL_MAX_BYTES = 32 * 1024;
export const KILL_GRACE_MS = 5000;
export const DRAIN_GRACE_MS = 5000;
const YIELD_EVERY_BYTES = 256 * 1024;
export const PROGRESS_EVERY_MS = 500;

export interface RunLimits {
  killGraceMs: number;
  drainGraceMs: number;
}

const DEFAULT_LIMITS: RunLimits = { killGraceMs: KILL_GRACE_MS, drainGraceMs: DRAIN_GRACE_MS };

export interface ProcessOutcome {
  exitCode: number | null;
  timedOut: boolean;
  readError?: string;
  outputIncomplete?: true;
}

/**
 * Spawns and drains both pipes into the sink. At the deadline, when `spec.signal` aborts, or when a pipe read fails, it
 * sends SIGTERM, then SIGKILL after `killGraceMs`, and stops waiting on a process or pipe `drainGraceMs` after that.
 * Without a `timeoutMs` a process may run as long as it wants.
 * Rejects only when the spawn throws.
 */
export async function runProcess(
  spawn: SpawnFn,
  spec: ProcessSpec,
  timeoutMs: number | undefined,
  sink: OutputSink,
  limits: RunLimits = DEFAULT_LIMITS,
  context?: string,
): Promise<ProcessOutcome> {
  const where = context ? ` (${context})` : '';
  const proc = spawn({ cmd: spec.cmd, cwd: spec.cwd, stdout: 'pipe', stderr: 'pipe', env: spec.env });
  let timedOut = false;
  let readError: string | undefined;
  let terminating = false;
  let exited = false;
  let outputIncomplete = false;
  const state = { drained: false };
  const timers: ReturnType<typeof setTimeout>[] = [];
  const readers: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>[] = [];
  let giveUp!: () => void;
  const gaveUp = new Promise<null>((resolve) => { giveUp = () => resolve(null); });

  const kill = (signal?: number) => { proc.kill?.(signal); };
  const terminate = () => {
    if (terminating) return;
    terminating = true;
    kill();
    timers.push(setTimeout(() => {
      kill(9);
      timers.push(setTimeout(giveUp, limits.drainGraceMs));
    }, limits.killGraceMs));
  };

  const failRead = (name: OutputStreamName, error: unknown) => {
    readError ??= `Reading ${name} failed: ${describeError(error)}`;
    terminate();
  };

  const drain = async (stream: unknown, name: OutputStreamName): Promise<void> => {
    try {
      if (stream) {
        const reader = (stream as ReadableStream<Uint8Array<ArrayBuffer>>).getReader();
        readers.push(reader);
        let sinceYield = 0;
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          sink.write(name, chunk.value);
          sinceYield += chunk.value.byteLength;
          if (sinceYield >= YIELD_EVERY_BYTES) {
            sinceYield = 0;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
      }
    } catch (error) {
      failRead(name, error);
    }
    try {
      sink.end(name);
    } catch (error) {
      failRead(name, error);
    }
  };

  const deadline = timeoutMs === undefined ? undefined : setTimeout(() => {
    if (exited) return;
    timedOut = true;
    terminate();
  }, timeoutMs);
  if (deadline) timers.push(deadline);
  if (spec.signal?.aborted) terminate();
  spec.signal?.addEventListener('abort', terminate);
  const drains = Promise.all([drain(proc.stdout, 'stdout'), drain(proc.stderr, 'stderr')]).then(() => { state.drained = true; });

  try {
    const exit = await Promise.race([
      proc.exited.then((code) => {
        exited = true;
        clearTimeout(deadline);
        spec.signal?.removeEventListener('abort', terminate);
        return { code };
      }),
      gaveUp,
    ]);
    if (!exit) {
      console.error(`Gave up waiting for ${spec.cmd.join(' ')} (pid ${String(proc.pid)}) to exit after SIGKILL${where}`);
    }
    if (exit && !state.drained) {
      let stopWaiting!: () => void;
      const waited = new Promise<void>((resolve) => { stopWaiting = resolve; });
      timers.push(setTimeout(stopWaiting, limits.drainGraceMs));
      await Promise.race([drains, waited, gaveUp]);
    }
    if (!state.drained) {
      outputIncomplete = true;
      console.error(`Gave up waiting on output of ${spec.cmd.join(' ')}${where}`);
      for (const reader of readers) reader.cancel().catch(noop);
      await Promise.race([drains, Bun.sleep(limits.drainGraceMs)]);
    }
    return { exitCode: exit ? exit.code : null, timedOut, readError, ...(outputIncomplete ? { outputIncomplete: true as const } : {}) };
  } finally {
    spec.signal?.removeEventListener('abort', terminate);
    for (const timer of timers) clearTimeout(timer);
  }
}

export class BufferedSink implements OutputSink {
  private readonly decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  private readonly parts: Record<OutputStreamName, string[]> = { stdout: [], stderr: [] };

  write(stream: OutputStreamName, chunk: Uint8Array<ArrayBuffer>): void {
    this.parts[stream].push(this.decoders[stream].decode(chunk, { stream: true }));
  }

  end(stream: OutputStreamName): void {
    this.parts[stream].push(this.decoders[stream].decode());
  }

  text(stream: OutputStreamName): string {
    return this.parts[stream].join('');
  }
}

export async function runBuffered(
  spawn: SpawnFn,
  spec: ProcessSpec,
  timeoutMs: number,
  limits?: RunLimits,
  context?: string,
): Promise<SpawnResult> {
  const sink = new BufferedSink();
  const { exitCode, timedOut, readError } = await runProcess(spawn, spec, timeoutMs, sink, limits, context);
  if (readError) throw new Error(readError);
  return { exitCode: exitCode ?? 137, stdout: sink.text('stdout'), stderr: sink.text('stderr'), timedOut };
}

export interface TailLine {
  stream: OutputStreamName;
  text: string;
  truncated?: true;
}

export class SseSink implements OutputSink {
  droppedLines = 0;
  droppedBytes = 0;
  readonly droppedTail: TailLine[] = [];
  private tailBytes = 0;
  private sentBytes = 0;
  private capped = false;
  private readonly splitters: Record<OutputStreamName, LineSplitter>;

  constructor(
    private readonly deliver: (stream: OutputStreamName, text: string, truncated: boolean) => void,
    private readonly maxBytes: number = MAX_STREAMED_BYTES,
  ) {
    this.splitters = {
      stdout: new LineSplitter((text, truncated, overflow) => this.line('stdout', text, truncated, overflow)),
      stderr: new LineSplitter((text, truncated, overflow) => this.line('stderr', text, truncated, overflow)),
    };
  }

  write(stream: OutputStreamName, chunk: Uint8Array<ArrayBuffer>): void {
    this.splitters[stream].push(chunk);
  }

  end(stream: OutputStreamName): void {
    this.splitters[stream].end();
  }

  private line(stream: OutputStreamName, text: string, truncated: boolean, overflowBytes: number): void {
    this.droppedBytes += overflowBytes;
    const cost = Buffer.byteLength(JSON.stringify(text)) + FRAME_OVERHEAD_BYTES;
    if (this.capped || this.sentBytes + cost > this.maxBytes) {
      this.capped = true;
      this.droppedLines++;
      this.droppedBytes += Buffer.byteLength(text);
      this.keepTail({ stream, text, ...(truncated ? { truncated: true as const } : {}) });
      return;
    }
    this.sentBytes += cost;
    this.deliver(stream, text, truncated);
  }

  private keepTail(entry: TailLine): void {
    this.droppedTail.push(entry);
    this.tailBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
    // The array JSON is the entries plus count-1 commas plus two brackets, so the sum of (size + 1) is one short of its length.
    while (this.droppedTail.length > RETAINED_LINES || this.tailBytes + 1 > TAIL_MAX_BYTES) {
      const oldest = this.droppedTail.shift();
      if (!oldest) break;
      this.tailBytes -= Buffer.byteLength(JSON.stringify(oldest)) + 1;
    }
  }
}

export interface ComposeFlowIO {
  /** Set on a streamed run, so a log line from the flow can name it. */
  readonly runId?: string;
  /** The flow says here when the run can be cancelled. A cancel ends the process of `run`, and `runQuiet` still works after it. */
  readonly cancel: RunCancel;
  phase(phase: ComposePhase, timeoutMs?: number): void;
  log(line: string, stream?: OutputStreamName): void;
  /** Runs a process and puts its output in the log. Compose's JSON progress goes to `progress` instead, when that is given. */
  run(spec: ProcessSpec, timeoutMs?: number, progress?: ComposeProgress): Promise<ProcessOutcome>;
  /** Runs a process whose output the flow reads itself and must never reach the log (`compose config` prints resolved secrets). */
  runQuiet(spec: ProcessSpec, timeoutMs: number): Promise<SpawnResult>;
  /** Takes the parsed output of `docker compose config`, so that the page can name what has not started yet. */
  expect(config: unknown): void;
  /** The service of a container, as far as the output given to `expect` names it. */
  serviceOf(container: string): ComposeService | undefined;
  servicesBehindRunOnce(): string[];
}

export type ComposeFlowOutcome =
  | { kind: 'finished'; phase: ComposePhase; result: ProcessOutcome; timeoutMs?: number }
  | { kind: 'spawn_failed'; phase: ComposePhase; error: unknown }
  | { kind: 'cancelled'; waitedFor?: string };

export type ComposeFlow = (io: ComposeFlowIO) => Promise<ComposeFlowOutcome>;

const encoder = new TextEncoder();

function logTo(sink: OutputSink): ComposeFlowIO['log'] {
  return (line, stream = 'stdout') => sink.write(stream, encoder.encode(`${line}\n`));
}

export function createBufferedIO(spawn: SpawnFn, context?: string): { io: ComposeFlowIO; output: Pick<BufferedSink, 'text'> } {
  const sink = new BufferedSink();
  const io: ComposeFlowIO = {
    cancel: new RunCancel(),
    phase: noop,
    log: logTo(sink),
    run: async (spec, timeoutMs, progress) => {
      const outcome = await runProcess(spawn, spec, timeoutMs, progress ? new ProgressSink(sink, progress) : sink, undefined, context);
      if (outcome.readError) throw new Error(outcome.readError);
      return { ...outcome, exitCode: outcome.exitCode ?? 137 };
    },
    runQuiet: (spec, timeoutMs) => runBuffered(spawn, spec, timeoutMs, undefined, context),
    expect: noop,
    serviceOf: () => undefined,
    servicesBehindRunOnce: () => [],
  };
  return { io, output: sink };
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_DETAIL_CHARS = 1000;

type Listener = (frame: ComposeFrameEvent) => void;

export class ComposeRun {
  readonly runId = crypto.randomUUID();
  finishedAt: number | null = null;
  private seq = 0;
  private lastPhase: ComposePhase | undefined;
  private resultFrame: ComposeResultFrame | undefined;
  private readonly listeners = new Set<Listener>();
  private readonly recentLines: ComposeLineFrame[] = [];
  private readonly cancel = new RunCancel((state) => {
    this.notify({ event: 'cancel', data: { seq: ++this.seq, state } });
  });
  private readonly sink = new SseSink((stream, text, truncated) => this.emitLine(stream, text, truncated));
  private readonly emitProgress = throttle(() => {
    if (!this.resultFrame) this.notify({ event: 'progress', data: { seq: ++this.seq, ...this.progress.snapshot() } });
  }, PROGRESS_EVERY_MS);
  private readonly progress = new RunProgress(this.emitProgress);
  private resolveDone!: (frame: ComposeResultFrame) => void;
  readonly done = new Promise<ComposeResultFrame>((resolve) => { this.resolveDone = resolve; });

  constructor(
    readonly action: ComposeAction,
    readonly stack: string,
    private readonly now: () => number,
    private readonly onFinish: () => void,
    private readonly limits?: RunLimits,
  ) {}

  get result(): ComposeResultFrame | undefined {
    return this.resultFrame;
  }

  get lastLines(): readonly ComposeLineFrame[] {
    return this.recentLines;
  }

  requestCancel(): 'cancelling' | CancelBlock {
    return this.cancel.request();
  }

  /** Delivers frames emitted from now on. Unsubscribing never touches the process. */
  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  start(flow: ComposeFlow, spawn: SpawnFn): void {
    this.execute(flow, spawn).catch((error: unknown) => {
      console.error(`Compose run ${this.runId} for ${this.stack} could not be finished:`, error);
    });
  }

  private async execute(flow: ComposeFlow, spawn: SpawnFn): Promise<void> {
    const io: ComposeFlowIO = {
      runId: this.runId,
      cancel: this.cancel,
      phase: (phase, timeoutMs) => this.emitPhase(phase, timeoutMs),
      log: logTo(this.sink),
      run: (spec, timeoutMs, progress) => {
        if (progress) {
          progress.watcher = this.progress;
          this.progress.newTry();
        }
        const signal = spec.signal ? AbortSignal.any([spec.signal, this.cancel.signal]) : this.cancel.signal;
        return runProcess(spawn, { ...spec, signal }, timeoutMs, progress ? new ProgressSink(this.sink, progress) : this.sink, this.limits, this.where());
      },
      runQuiet: (spec, timeoutMs) => runBuffered(spawn, spec, timeoutMs, this.limits, this.where()),
      expect: (config) => this.progress.expect(config),
      serviceOf: (container) => this.progress.serviceOf(container),
      servicesBehindRunOnce: () => this.progress.servicesBehindRunOnce(),
    };

    let outcome: ComposeFlowOutcome | undefined;
    let unexpected: unknown;
    try {
      outcome = await flow(io);
    } catch (error) {
      console.error(`Compose run ${this.runId} for ${this.stack} failed unexpectedly:`, error);
      unexpected = error;
    }
    this.finish(outcome, unexpected);
  }

  private where(): string {
    return `run ${this.runId}, ${this.action} ${this.stack}, phase ${this.lastPhase ?? 'none'}`;
  }

  private finish(outcome: ComposeFlowOutcome | undefined, unexpected: unknown): void {
    let frame: ComposeResultFrame;
    let finishedAt: number;
    try {
      frame = this.buildResult(outcome, unexpected);
      finishedAt = this.now();
    } catch (error) {
      console.error(`Compose run ${this.runId} for ${this.stack} could not build its result:`, error);
      frame = {
        seq: this.seq + 1,
        status: 'failed',
        exitCode: null,
        timedOut: false,
        detail: `The agent could not build the result of this run: ${describeError(error)}`.slice(0, MAX_DETAIL_CHARS),
        droppedLines: this.sink.droppedLines,
        droppedBytes: this.sink.droppedBytes,
      };
      finishedAt = Date.now();
    }
    this.seq = frame.seq;
    this.resultFrame = frame;
    this.finishedAt = finishedAt;
    this.emitProgress.cancel();
    this.notify({ event: 'result', data: frame });
    try {
      this.onFinish();
    } catch (error) {
      console.error(`Compose run ${this.runId} for ${this.stack} could not prune finished runs:`, error);
    }
    this.resolveDone(frame);
  }

  private buildResult(outcome: ComposeFlowOutcome | undefined, unexpected: unknown): ComposeResultFrame {
    const counts = {
      droppedLines: this.sink.droppedLines,
      droppedBytes: this.sink.droppedBytes,
      ...(this.sink.droppedLines > 0 ? { tail: [...this.sink.droppedTail] } : {}),
    };
    const body = (() => {
      if (!outcome) {
        return this.spawnFailure(this.lastPhase, unexpected);
      }
      if (outcome.kind === 'spawn_failed') {
        return this.spawnFailure(outcome.phase, outcome.error);
      }
      if (outcome.kind === 'cancelled') {
        return { status: 'cancelled' as const, exitCode: null, timedOut: false, ...(outcome.waitedFor ? { waitedFor: outcome.waitedFor } : {}) };
      }
      const { result, phase, timeoutMs } = outcome;
      const detail = result.readError ? { detail: result.readError.slice(0, MAX_DETAIL_CHARS) } : {};
      const incomplete = result.outputIncomplete ? { outputIncomplete: true as const } : {};
      if (result.timedOut || result.exitCode !== 0 || result.readError) {
        console.error(
          `Compose run ${this.runId} (${this.action} ${this.stack}) failed in phase ${phase}: exit ${String(result.exitCode)}, timedOut ${String(result.timedOut)}${result.readError ? `, ${result.readError}` : ''}`,
        );
      }
      if (result.timedOut) {
        return { status: 'failed' as const, exitCode: result.exitCode, timedOut: true, timeoutMs, failedPhase: phase, ...detail, ...incomplete };
      }
      if (result.exitCode !== 0 || result.readError) {
        return { status: 'failed' as const, exitCode: result.exitCode, timedOut: false, failedPhase: phase, ...detail, ...incomplete };
      }
      return { status: 'success' as const, exitCode: 0, timedOut: false, ...incomplete };
    })();

    return { seq: this.seq + 1, ...body, ...counts };
  }

  private spawnFailure(phase: ComposePhase | undefined, error: unknown) {
    return {
      status: 'failed' as const,
      exitCode: null,
      timedOut: false,
      ...(phase ? { failedPhase: phase } : {}),
      code: 'compose_spawn_failed',
      detail: describeError(error).slice(0, MAX_DETAIL_CHARS),
    };
  }

  private emitPhase(phase: ComposePhase, timeoutMs?: number): void {
    this.lastPhase = phase;
    this.notify({ event: 'phase', data: { seq: ++this.seq, phase, ...(timeoutMs === undefined ? {} : { timeoutMs }) } });
  }

  private emitLine(stream: OutputStreamName, text: string, truncated: boolean): void {
    if (this.resultFrame) return;
    const data: ComposeLineFrame = { seq: ++this.seq, stream, text, ...(truncated ? { truncated: true as const } : {}) };
    this.recentLines.push(data);
    if (this.recentLines.length > RETAINED_LINES) this.recentLines.shift();
    this.notify({ event: 'line', data });
  }

  private notify(frame: ComposeFrameEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(frame);
      } catch (error) {
        console.error(`Compose run ${this.runId} subscriber failed:`, error);
      }
    }
  }
}

export interface ComposeRunRegistryOptions {
  retentionMs?: number;
  maxRuns?: number;
  now?: () => number;
  limits?: RunLimits;
}

/** In-memory index of compose runs. Finished runs linger so a later re-attach can read their result, running ones are never evicted. */
export class ComposeRunRegistry {
  private readonly runs = new Map<string, ComposeRun>();
  private readonly retentionMs: number;
  private readonly maxRuns: number;
  private readonly now: () => number;
  private readonly limits: RunLimits | undefined;

  constructor(options: ComposeRunRegistryOptions = {}) {
    this.retentionMs = options.retentionMs ?? RUN_RETENTION_MS;
    this.maxRuns = options.maxRuns ?? MAX_RETAINED_RUNS;
    this.now = options.now ?? Date.now;
    this.limits = options.limits;
  }

  create(action: ComposeAction, stack: string): ComposeRun {
    const run = new ComposeRun(action, stack, this.now, () => this.prune(), this.limits);
    this.runs.set(run.runId, run);
    this.prune();
    return run;
  }

  get(runId: string): ComposeRun | undefined {
    this.prune();
    return this.runs.get(runId);
  }

  get size(): number {
    this.prune();
    return this.runs.size;
  }

  private prune(): void {
    const t = this.now();
    for (const [id, run] of this.runs) {
      if (run.finishedAt !== null && t - run.finishedAt >= this.retentionMs) this.runs.delete(id);
    }
    let excess = this.runs.size - this.maxRuns;
    for (const [id, run] of this.runs) {
      if (excess <= 0) break;
      if (run.finishedAt !== null) {
        this.runs.delete(id);
        excess--;
      }
    }
  }
}

export const composeRunRegistry = new ComposeRunRegistry();
