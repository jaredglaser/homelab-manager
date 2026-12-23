import type { Readable } from 'node:stream';
import type Dockerode from 'dockerode';
import { subscribe as subscribeToContainerEvents } from '../lib/docker-events-broadcaster';
import { createSseStream, type SseEmitter } from '../lib/sse-stream';
import type { LogErrorFrame } from '../types/protocol';
import { isContainerGone } from './stats';

export const CONTAINER_REMOVED_MESSAGE = 'This container was removed, so its logs have ended.';
export const PROXY_BLOCKS_LOGS_MESSAGE =
  'The Docker socket proxy on this host does not allow reading logs. Set ALLOW_LOGS=1 on the proxy, then open the logs again.';
export const DRIVER_KEEPS_NO_LOGS_MESSAGE =
  'This container uses a logging driver that keeps no logs Docker can read. Change its logging driver to see logs here.';

/**
 * Stream a Docker container's logs to the client over a Server-Sent Events (SSE) connection.
 *
 * 1. **Backlog phase** - Fetches the last 200 lines without following, sends them as SSE data
 *    events, then emits a `backlog_done` event.
 * 2. **Live phase** - Follows new lines from the last timestamp sent. Docker ends a follow when
 *    the container stops, so the stream then waits for the container's next run and follows
 *    that, until the client disconnects or the container is removed.
 *
 * Clients MUST handle the `error` SSE event since the HTTP status is always 200
 * (the Response is returned before the stream starts).
 *
 * @param docker - Dockerode client used to interact with the Docker daemon
 * @param containerId - The ID or name of the container whose logs will be streamed
 * @param request - The HTTP request; its abort signal is used to clean up the log stream on client disconnect
 * @returns A Response exposing an SSE stream that emits JSON-encoded log lines and error events
 */
export function handleLogStream(
  docker: Dockerode,
  containerId: string,
  request: Request
): Response {
  return createSseStream(request, {
    onStart: (emit) => {
      const stopped = new AbortController();
      void streamLogs(docker, containerId, emit, stopped.signal);
      return () => stopped.abort();
    },
  });
}

async function streamLogs(
  docker: Dockerode,
  containerId: string,
  emit: SseEmitter,
  stopped: AbortSignal,
): Promise<void> {
  const container = docker.getContainer(containerId);
  let backlogSent = false;

  try {
    const info = await container.inspect();
    const isTty = info.Config.Tty;

    let muxedRemainder: Buffer = Buffer.alloc(0);
    let lastTimestamp: string | null = null;

    const emitLines = (chunk: Buffer): void => {
      let lines: LogLine[];
      if (isTty) {
        lines = parseTtyChunk(chunk);
      } else {
        const result = parseMuxedChunk(muxedRemainder.length > 0 ? Buffer.concat([muxedRemainder, chunk]) : chunk);
        lines = result.lines;
        muxedRemainder = result.remainder;
      }

      for (const line of lines) {
        emit.data(line);
        lastTimestamp = extractTimestamp(line.text) ?? lastTimestamp;
      }
    };

    // Captured before the backlog fetch so a follow with no timestamp to resume from still covers lines written during it.
    const fallbackSinceSeconds = Date.now() / 1000;
    // Docker's `since` is inclusive and a JS Date holds milliseconds, so the last line sent would match again. 1 ms later skips it.
    const sinceSeconds = (): number =>
      lastTimestamp ? (new Date(lastTimestamp).getTime() + 1) / 1000 : fallbackSinceSeconds;

    const backlog = await container.logs({
      follow: false,
      stdout: true,
      stderr: true,
      tail: 200,
      timestamps: true,
    }).catch(throwLogsFailure);
    // Dockerode returns a Buffer (not a stream) when follow is false
    emitLines(Buffer.isBuffer(backlog) ? backlog : Buffer.from(String(backlog)));

    if (stopped.aborted) return;
    emit.event('backlog_done', {});
    backlogSent = true;

    let run = info.State.StartedAt;
    for (;;) {
      muxedRemainder = Buffer.alloc(0);
      await followUntilEnd(container, sinceSeconds(), emitLines, stopped);
      run = await nextRun(docker, info.Id, run, stopped);
    }
  } catch (error) {
    if (stopped.aborted) return;
    if (error instanceof Error && isContainerGone(error)) {
      emit.event('error', {
        error: backlogSent ? CONTAINER_REMOVED_MESSAGE : 'Container not found',
        gone: true,
      } satisfies LogErrorFrame);
    } else {
      console.error(`Log stream failed for container ${containerId}:`, error);
      emit.event('error', {
        error: error instanceof Error ? error.message : String(error),
        gone: error instanceof LogsRefusedError || undefined,
      } satisfies LogErrorFrame);
    }
    emit.close();
  }
}

/** Reading the logs was refused, and would be refused again on every attempt. `message` is for the viewer, `cause` is what Docker or its proxy answered. */
class LogsRefusedError extends Error {}

/** The proxy refuses with an HTML page. Docker itself answers 403 as JSON, when an authorization plugin refuses, and ALLOW_LOGS changes nothing there. */
function isProxyPage(error: unknown): boolean {
  // eslint-disable-next-line local/no-error-message-matching -- Dockerode keeps the body of a refused follow in the message only
  return error instanceof Error && /<html/i.test(error.message);
}

/** For the logs calls only: a 403 on any other call does not mean that ALLOW_LOGS=1 would fix it. */
function throwLogsFailure(error: unknown): never {
  const statusCode = error instanceof Error && 'statusCode' in error ? error.statusCode : undefined;
  if (statusCode === 403 && isProxyPage(error)) throw new LogsRefusedError(PROXY_BLOCKS_LOGS_MESSAGE, { cause: error });
  if (statusCode === 501) throw new LogsRefusedError(DRIVER_KEEPS_NO_LOGS_MESSAGE, { cause: error });
  throw error;
}

async function followUntilEnd(
  container: Dockerode.Container,
  sinceSeconds: number,
  onChunk: (chunk: Buffer) => void,
  stopped: AbortSignal,
): Promise<void> {
  // @types/dockerode 4.0.1 types the follow result as any, so the cast is what gives it the Readable API.
  const stream = (await container.logs({
    follow: true,
    stdout: true,
    stderr: true,
    since: sinceSeconds,
    timestamps: true,
  }).catch(throwLogsFailure)) as unknown as Readable;

  const destroy = () => {
    stream.destroy();
  };
  if (stopped.aborted) return destroy();
  stopped.addEventListener('abort', destroy, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      stream.on('data', onChunk);
      stream.on('end', resolve);
      stream.on('close', resolve);
      stream.on('error', reject);
    });
  } finally {
    stopped.removeEventListener('abort', destroy);
  }
}

/**
 * Resolves with the start time of the container's next run, which may already have ended. Rejects when the container is gone or `stopped` aborts.
 * Only the start time decides. A short run is over before the inspect, so `State.Running` would hide its lines, and Docker can report the ended run as running for a moment after its follow ends.
 */
function nextRun(
  docker: Dockerode,
  fullId: string,
  endedRun: string,
  stopped: AbortSignal,
): Promise<string> {
  // The first subscriber to the events feed makes it list and inspect every container.
  stopped.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<string>();

  const check = async () => {
    try {
      const { State } = await docker.getContainer(fullId).inspect();
      if (State.StartedAt !== endedRun) resolve(State.StartedAt);
    } catch (error) {
      reject(error);
    }
  };

  // The feed's `init` arrives on subscribe and again after it reconnects, so a start it missed is still seen.
  const subscription = subscribeToContainerEvents(docker, (event) => {
    if (event.op === 'init' || (event.op === 'upsert' ? event.container.Id : event.containerId) === fullId) {
      void check();
    }
  });
  const abort = () => reject(stopped.reason);
  stopped.addEventListener('abort', abort, { once: true });

  return promise.finally(() => {
    stopped.removeEventListener('abort', abort);
    void subscription.then((unsubscribe) => unsubscribe());
  });
}

/**
 * Extract a Docker timestamp from the beginning of a log line.
 *
 * Docker timestamps appear as the first space-delimited token and look like
 * `2026-03-29T12:30:45.123456789Z`. This function validates basic structure
 * (length > 10, dash at index 4, contains 'T').
 *
 * @param text - A log line potentially prefixed with a Docker timestamp
 * @returns The timestamp string if found, or null
 */
function extractTimestamp(text: string): string | null {
  const spaceIdx = text.indexOf(' ');
  if (spaceIdx <= 10) return null;
  const token = text.substring(0, spaceIdx);
  if (token[4] === '-' && token.includes('T')) {
    return token;
  }
  return null;
}

interface LogLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

/**
 * Parse a TTY-mode Docker log chunk into individual log lines.
 *
 * Splits the chunk by newline, discards empty lines, and marks every line as `stdout`.
 * In TTY mode, Docker multiplexes stdout and stderr into a single stream with no
 * framing headers, so individual lines cannot be attributed to a specific stream.
 *
 * @param chunk - Raw buffer read from a container's TTY log stream
 * @returns An array of `LogLine` objects where `stream` is `'stdout'` and `text` is each non-empty line from the chunk
 */
function parseTtyChunk(chunk: Buffer): LogLine[] {
  return chunk
    .toString()
    .split('\n')
    .filter((line) => line.length > 0)
    .map((text) => ({ stream: 'stdout' as const, text }));
}

interface MuxedParseResult {
  lines: LogLine[];
  remainder: Buffer;
}

/**
 * Parse a Docker multiplexed log buffer into individual log lines with stream metadata.
 *
 * Returns any incomplete frame bytes as `remainder` so the caller can prepend them
 * to the next chunk, preventing data loss at chunk boundaries.
 *
 * @param chunk - A buffer containing Docker's multiplexed log frames (8-byte headers followed by payloads).
 * @returns An object with parsed `lines` and any incomplete `remainder` bytes.
 */
function parseMuxedChunk(chunk: Buffer): MuxedParseResult {
  const lines: LogLine[] = [];
  let offset = 0;

  while (offset + 8 <= chunk.length) {
    const streamType = chunk[offset] === 2 ? 'stderr' : 'stdout';
    const size = chunk.readUInt32BE(offset + 4);

    if (offset + 8 + size > chunk.length) break;

    offset += 8;
    const text = chunk.subarray(offset, offset + size).toString().trimEnd();
    if (text.length > 0) {
      lines.push({ stream: streamType, text });
    }
    offset += size;
  }

  const remainder = offset < chunk.length ? chunk.subarray(offset) : Buffer.alloc(0);
  return { lines, remainder };
}
