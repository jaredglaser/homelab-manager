import type { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { z } from 'zod';
import { createSseStream, type SseEmitter } from '../lib/sse-stream';
import { subscribe as subscribeToContainerEvents, ZERO_TIMESTAMP } from '../lib/docker-events-broadcaster';
import type { AgentStatsEvent } from '../types/protocol';

const zPreviousCpuSample = z.object({ precpu_stats: z.object({ system_cpu_usage: z.number() }) });

const DEFAULT_REFRESH_INTERVAL_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;

export interface StatsStreamOptions {
  refreshIntervalMs?: number;
  pollIntervalMs?: number;
  /** Close the stream after this many consecutive refresh failures (default: 10). */
  maxConsecutiveFailures?: number;
  subscribe?: typeof subscribeToContainerEvents;
}

/** Tracked state from the previous stats frame for rate calculations. */
interface PreviousFrame {
  timestamp: string;
  networkRxBytes: number;
  networkTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
}

/** Safe number: returns 0 if the value is NaN, Infinity, or not a finite number. */
function safeNum(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

/** Check if a Dockerode error indicates the container no longer exists (404 or 409). */
export function isContainerGone(error: Error): boolean {
  // eslint-disable-next-line local/no-error-message-matching -- Dockerode gives no code for a gone container
  return /\(HTTP code (404|409)\)/.test(error.message);
}

/** Sum rx_bytes and tx_bytes across all network interfaces. */
function sumNetworkBytes(networks: Record<string, { rx_bytes?: number; tx_bytes?: number }> | undefined): { rx: number; tx: number } {
  if (!networks || typeof networks !== 'object') return { rx: 0, tx: 0 };
  let rx = 0;
  let tx = 0;
  for (const iface of Object.values(networks)) {
    rx += iface.rx_bytes ?? 0;
    tx += iface.tx_bytes ?? 0;
  }
  return { rx, tx };
}

/** Sum read and write bytes from blkio_stats.io_service_bytes_recursive. */
function sumBlockIOBytes(blkioStats: { io_service_bytes_recursive?: Array<{ op: string; value: number }> } | undefined): { read: number; write: number } {
  const entries = blkioStats?.io_service_bytes_recursive;
  if (!Array.isArray(entries)) return { read: 0, write: 0 };
  let read = 0;
  let write = 0;
  for (const entry of entries) {
    if (entry.op === 'read' || entry.op === 'Read') read += entry.value ?? 0;
    if (entry.op === 'write' || entry.op === 'Write') write += entry.value ?? 0;
  }
  return { read, write };
}

/**
 * Compute flat metrics from a raw Docker stats frame.
 * Rate fields (network, block I/O) require a previous frame; first frame emits 0.
 * Returns null for Docker's zero-sentinel frames, which carry no sample yet.
 */
export function computeMetrics(
  containerId: string,
  containerName: string,
  image: string,
  stats: Record<string, any>,
  prevFrames: Map<string, PreviousFrame>,
): AgentStatsEvent | null {
  // A zero-sentinel read means Docker has no sample yet. Emitting it would plant
  // a year-1 row whose min(time) then drives multi-year aggregate backfills.
  if (stats.read === ZERO_TIMESTAMP) return null;

  // CPU (Docker CLI formula)
  // A restarted container counts its CPU time from zero again, so its first sample can be lower than the one before.
  const cpuDelta = Math.max(0, (stats.cpu_stats?.cpu_usage?.total_usage ?? 0) - (stats.precpu_stats?.cpu_usage?.total_usage ?? 0));
  const systemDelta = (stats.cpu_stats?.system_cpu_usage ?? 0) - (stats.precpu_stats?.system_cpu_usage ?? 0);
  const onlineCpus = stats.cpu_stats?.online_cpus ?? 1;
  const cpuPercent = systemDelta > 0 ? (cpuDelta / systemDelta) * onlineCpus * 100 : 0;

  // Memory
  const memUsageRaw = stats.memory_stats?.usage ?? 0;
  const memCache = stats.memory_stats?.stats?.cache ?? 0;
  const memoryUsage = Math.max(0, memUsageRaw - memCache);
  const memoryLimit = stats.memory_stats?.limit ?? 0;
  const memoryPercent = memoryLimit > 0 ? (memoryUsage / memoryLimit) * 100 : 0;

  // Network totals
  const net = sumNetworkBytes(stats.networks);

  // Block I/O totals
  const blk = sumBlockIOBytes(stats.blkio_stats);

  // Timestamp
  const timestamp: string = stats.read ?? new Date().toISOString();

  // Rate calculations
  let networkRxBytesPerSec = 0;
  let networkTxBytesPerSec = 0;
  let blockReadBytesPerSec = 0;
  let blockWriteBytesPerSec = 0;

  const prev = prevFrames.get(containerId);
  if (prev) {
    const timeDeltaSec = (new Date(timestamp).getTime() - new Date(prev.timestamp).getTime()) / 1000;
    if (timeDeltaSec > 0) {
      networkRxBytesPerSec = Math.max(0, (net.rx - prev.networkRxBytes) / timeDeltaSec);
      networkTxBytesPerSec = Math.max(0, (net.tx - prev.networkTxBytes) / timeDeltaSec);
      blockReadBytesPerSec = Math.max(0, (blk.read - prev.blockReadBytes) / timeDeltaSec);
      blockWriteBytesPerSec = Math.max(0, (blk.write - prev.blockWriteBytes) / timeDeltaSec);
    }
  }

  // Store current frame for next rate calculation
  prevFrames.set(containerId, {
    timestamp,
    networkRxBytes: net.rx,
    networkTxBytes: net.tx,
    blockReadBytes: blk.read,
    blockWriteBytes: blk.write,
  });

  return {
    containerId,
    containerName,
    image,
    cpuPercent: safeNum(cpuPercent),
    memoryUsage: safeNum(memoryUsage),
    memoryLimit: safeNum(memoryLimit),
    memoryPercent: safeNum(memoryPercent),
    networkRxBytesPerSec: safeNum(networkRxBytesPerSec),
    networkTxBytesPerSec: safeNum(networkTxBytesPerSec),
    blockReadBytesPerSec: safeNum(blockReadBytesPerSec),
    blockWriteBytesPerSec: safeNum(blockWriteBytesPerSec),
    timestamp,
  };
}

/** Shared mutable state for a single SSE stats session. */
interface StreamContext {
  /** Flipped by the stream's cleanup, so the poll loop stops once the consumer is gone. */
  stopped: boolean;
  readonly emit: SseEmitter;
  /** One entry per container from the moment its stream is requested until it ends, so no container gets two. */
  readonly containerStreams: Map<string, ContainerStream>;
  readonly pollIntervalMs: number;
  /** Wait before the next refresh while a container has no stream. */
  retryDelayMs: number;
  /** A container may have started since the last container list was requested. */
  containerStarted: boolean;
  /** Ends the wait for the next poll early. */
  wake: () => void;
}

interface ContainerStream {
  /** Null while Docker has not answered yet. */
  readable: Readable | null;
  receivedStats: boolean;
}

/** Enqueue a JSON error payload as an SSE event. */
function sendErrorSSE(ctx: StreamContext, payload: Record<string, unknown>, event = 'container-error'): void {
  ctx.emit.event(event, payload);
}

function destroyStream(ctx: StreamContext, containerId: string): void {
  const readable = ctx.containerStreams.get(containerId)?.readable;
  ctx.containerStreams.delete(containerId);
  if (typeof readable?.destroy === 'function') readable.destroy();
}

function destroyAllStreams(ctx: StreamContext): void {
  for (const id of ctx.containerStreams.keys()) destroyStream(ctx, id);
}

/**
 * Parse newline-delimited JSON stats from a Docker stats stream chunk.
 * Calls `onStats` for each complete JSON frame.
 */
function parseStatsChunks(
  buffer: string,
  chunk: Buffer,
  onStats: (stats: unknown) => void,
  onError: () => void,
): string {
  buffer += chunk.toString();

  let newlineIdx;
  while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newlineIdx).trim();
    buffer = buffer.slice(newlineIdx + 1);
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      onError();
      continue;
    }
    onStats(parsed);
  }
  return buffer;
}

/**
 * Docker's first sample of a stream, and the first one after a stopped container starts again,
 * has no earlier CPU sample to compare with. The CPU formula would then give the average since
 * the container started instead of the current use.
 */
function hasPreviousCpuSample(stats: unknown): boolean {
  return zPreviousCpuSample.safeParse(stats).success;
}

/** Open a Docker stats stream for a single container and wire up SSE forwarding. */
function openContainerStream(
  ctx: StreamContext,
  docker: Dockerode,
  containerInfo: Dockerode.ContainerInfo,
  prevFrames: Map<string, PreviousFrame>,
): void {
  const id = containerInfo.Id;
  const name = containerInfo.Names[0]?.replace(/^\//, '') ?? id;
  const image = containerInfo.Image;
  const container = docker.getContainer(id);
  const stream: ContainerStream = { readable: null, receivedStats: false };
  ctx.containerStreams.set(id, stream);
  const isCurrent = () => ctx.containerStreams.get(id) === stream;
  const forget = () => {
    if (!isCurrent()) return;
    ctx.containerStreams.delete(id);
    // A container whose stats always fail must not keep the wait long for the ones that worked until now.
    if (stream.receivedStats) ctx.retryDelayMs = ctx.pollIntervalMs;
  };

  container.stats({ stream: true }).then((statsStream) => {
    // @types/dockerode 4.0.1 types stats() stream result as any; cast required to use Readable API
    const readable = statsStream as unknown as Readable;
    if (!isCurrent()) {
      if (typeof readable.destroy === 'function') readable.destroy();
      return;
    }
    stream.readable = readable;

    let buffer = '';
    let isFirstSample = true;
    readable.on('data', (chunk: Buffer) => {
      if (!isCurrent()) return;
      buffer = parseStatsChunks(buffer, chunk, (stats) => {
        stream.receivedStats = true;
        const metrics = computeMetrics(id, name, image, stats as Record<string, any>, prevFrames);
        const lacksCpuSample = isFirstSample && !hasPreviousCpuSample(stats);
        isFirstSample = metrics === null;
        if (metrics && !lacksCpuSample) ctx.emit.data(metrics);
      }, () => {
        console.error(`Malformed stats JSON from container ${id}, skipping frame`);
      });
    });

    readable.on('error', (error: Error) => {
      forget();
      if (isContainerGone(error)) return; // Container removed while streaming: normal lifecycle, not an error
      console.error(`Stats stream error for container ${id}:`, error.message);
      sendErrorSSE(ctx, { containerId: id, error: error.message });
    });

    readable.on('end', forget);
    readable.on('close', forget);
  }).catch((error: Error) => {
    forget();
    if (isContainerGone(error)) return; // Container removed between list and stats (race condition)
    console.error(`Failed to open stats stream for container ${id}:`, error.message);
    sendErrorSSE(ctx, { containerId: id, error: error.message });
  });
}

/**
 * Bring the open streams in line with the running containers:
 * - Destroy streams for removed containers
 * - Open a stream for every container without one, whether it is new or its stream broke
 * - Emit a `containers` SSE event with the current ID list
 */
function reconcileContainers(
  ctx: StreamContext,
  docker: Dockerode,
  current: Dockerode.ContainerInfo[],
  prevFrames: Map<string, PreviousFrame>,
): void {
  const currentIds = new Set(current.map(c => c.Id));

  for (const id of ctx.containerStreams.keys()) {
    if (!currentIds.has(id)) destroyStream(ctx, id);
  }
  for (const id of prevFrames.keys()) {
    if (!currentIds.has(id)) prevFrames.delete(id);
  }

  for (const c of current) {
    if (!ctx.containerStreams.has(c.Id)) openContainerStream(ctx, docker, c, prevFrames);
  }

  ctx.emit.event('containers', { ids: [...currentIds] });
}

/**
 * Attempt a single container-list refresh. Returns the updated container list
 * on success, or `null` on failure (after logging and sending an SSE error).
 */
async function tryRefreshContainers(
  ctx: StreamContext,
  docker: Dockerode,
  failureCount: number,
  maxFailures: number,
  prevFrames: Map<string, PreviousFrame>,
): Promise<{ containers: Dockerode.ContainerInfo[]; shouldBreak: boolean } | null> {
  try {
    const current = await docker.listContainers({ all: false });
    if (ctx.stopped) return { containers: current, shouldBreak: true };
    reconcileContainers(ctx, docker, current, prevFrames);
    return { containers: current, shouldBreak: false };
  } catch (error) {
    const count = failureCount + 1;
    console.error(`Failed to refresh container list (${count}/${maxFailures}):`, error);
    const msg = error instanceof Error ? error.message : String(error);
    sendErrorSSE(ctx, { error: msg, type: 'refresh_failed' });

    if (count >= maxFailures) {
      console.error('Max consecutive refresh failures reached, closing stats stream');
      ctx.emit.event('error', { error: 'Docker daemon unreachable, stream closed' });
    }
    return null;
  }
}

function waitForNextPoll(ctx: StreamContext): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ctx.pollIntervalMs);
    ctx.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/** Run the poll-and-refresh loop, emitting SSE events for container stats. */
async function runStatsLoop(
  ctx: StreamContext,
  docker: Dockerode,
  refreshIntervalMs: number,
  maxConsecutiveFailures: number,
): Promise<void> {
  const prevFrames = new Map<string, PreviousFrame>();
  let containers = await docker.listContainers({ all: false });
  if (ctx.stopped) return;
  let lastRefresh = Date.now();
  let consecutiveFailures = 0;

  reconcileContainers(ctx, docker, containers, prevFrames);

  while (!ctx.stopped) {
    if (!ctx.containerStarted) await waitForNextPoll(ctx);
    if (ctx.stopped) break;

    const { containerStarted } = ctx;
    ctx.containerStarted = false;

    const streamsBroken = containers.some(c => !ctx.containerStreams.has(c.Id));
    const now = Date.now();
    const retryDue = streamsBroken && now - lastRefresh >= ctx.retryDelayMs;
    if (!containerStarted && !retryDue && now - lastRefresh < refreshIntervalMs) continue;
    lastRefresh = now;
    if (retryDue) ctx.retryDelayMs = Math.min(ctx.retryDelayMs * 2, refreshIntervalMs);

    const result = await tryRefreshContainers(ctx, docker, consecutiveFailures, maxConsecutiveFailures, prevFrames);
    if (!result) {
      consecutiveFailures++;
      if (consecutiveFailures >= maxConsecutiveFailures) break;
      continue;
    }
    if (result.shouldBreak) break;
    containers = result.containers;
    consecutiveFailures = 0;
  }

  destroyAllStreams(ctx);
  ctx.emit.close();
}

/**
 * Create an SSE Response that streams live Docker container stats.
 *
 * Opens a `stats({ stream: true })` connection per running container and forwards
 * NDJSON frames as SSE `data` events. A background poll loop refreshes the container
 * list every `refreshIntervalMs` (checked every `pollIntervalMs`), opening streams for
 * new containers and destroying stale ones. Docker's event for a started container brings
 * the refresh forward to right away. A stream that breaks, as all of them do when the socket
 * proxy restarts, brings it forward to the next poll. While streams stay broken, the wait
 * between refreshes doubles up to `refreshIntervalMs`. It starts over when a stream breaks
 * that had sent stats.
 *
 * SSE event types emitted:
 * - `data` (default): `{ containerId, containerName, image, cpuPercent, memoryUsage, ... }`, pre-computed metrics
 * - `containers`: `{ ids: string[] }`, emitted after each container list refresh
 * - `container-error`: `{ containerId, error }`, per-container stream or open failure
 * - `container-error` with `type: "refresh_failed"`: `{ error, type }`, container list refresh failure
 * - `error`: `{ error }`, fatal stream-level failure (e.g. initial listContainers fails)
 *
 * Clients MUST handle the `error` and `container-error` SSE events since the HTTP
 * status is always 200 (the Response is returned before async start() runs).
 *
 * The stream closes when the client disconnects (abort signal) or after
 * `maxConsecutiveFailures` consecutive refresh failures (circuit breaker).
 *
 * @param docker - Dockerode client used to interact with the Docker daemon
 * @param request - The HTTP request; its abort signal triggers cleanup
 * @param options - Tuning knobs for poll/refresh intervals and failure threshold
 */
export function handleStatsStream(
  docker: Dockerode,
  request: Request,
  options: StatsStreamOptions = {}
): Response {
  const refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const subscribe = options.subscribe ?? subscribeToContainerEvents;

  return createSseStream(request, {
    onStart: (emit) => {
      const ctx: StreamContext = {
        stopped: false,
        emit,
        containerStreams: new Map(),
        pollIntervalMs,
        retryDelayMs: pollIntervalMs,
        containerStarted: false,
        wake: () => {},
      };

      // `init` comes again after the event feed reconnects, which is the only sign of a start it missed.
      // A container that already has a stream counts too: a list read while it was stopped may be about to end that stream.
      const subscription = subscribe(docker, (event) => {
        if (event.op === 'destroy' || (event.op === 'upsert' && event.container.State !== 'running')) return;
        ctx.containerStarted = true;
        ctx.wake();
      });

      // Not awaited: the cleanup below has to be registered before the poll
      // loop blocks, or a teardown mid-loop would never stop it.
      void runStatsLoop(ctx, docker, refreshIntervalMs, maxConsecutiveFailures).catch((error) => {
        console.error('Failed to start stats stream:', error);
        const msg = error instanceof Error ? error.message : String(error);
        emit.event('error', { error: msg });
        emit.close();
      });

      return () => {
        ctx.stopped = true;
        destroyAllStreams(ctx);
        void subscription.then((unsubscribe) => unsubscribe());
      };
    },
  });
}
