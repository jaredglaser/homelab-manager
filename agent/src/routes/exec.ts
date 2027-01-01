import type Dockerode from 'dockerode';
import type { Duplex } from 'node:stream';
import net from 'node:net';
import type { AgentExecShellFrame } from '../types/protocol';

/**
 * Candidate shells probed in order when preferred is 'auto'.
 *
 * zsh is intentionally absent here even though it appears in
 * ALLOWED_EXPLICIT_SHELLS: zsh has a slow startup and is rare in containers,
 * so probing for it on every auto session would add latency for the common
 * case. A user who specifically wants zsh can request it by name.
 */
const PROBE_SHELLS = ['bash', 'sh', 'ash'] as const;

/** Shells the client is allowed to request explicitly. Anything else is rejected. */
const ALLOWED_EXPLICIT_SHELLS = new Set(['bash', 'sh', 'ash', 'zsh']);

/** The close reasons are shown to the user. A WebSocket allows at most 123 bytes for one. */
export const EXEC_CLOSE_REASON = {
  shellKilled: 'The shell was killed before it could start. The container has probably run out of memory.',
  containerNotRunning: "This container isn't running.",
  startFailed: "Docker couldn't start a shell. The agent's log on this host says why.",
  connectionLost: 'The connection to this terminal was lost. Programs you started in it may still be running.',
  shellExited: 'Shell exited',
} as const;

/** The app offers no Reconnect button for this close code. */
const RETRY_IS_USELESS = 1008;

export function missingShellReason(preferred: string): string {
  return preferred === 'auto'
    ? "This container has no bash, sh or ash, so a terminal can't open in it."
    : `This container has no ${preferred}. Pick another shell.`;
}

/** The exit code of a process ended by SIGKILL, which is what the kernel sends when a container has no memory left. */
const KILLED_EXIT_CODE = 137;
/** Docker's exit codes for a command that is not executable or not there. */
const COMMAND_MISSING_EXIT_CODES = [126, 127];

interface ExecInstance {
  id?: string;
  start(opts: { hijack: boolean; stdin: boolean }): Promise<Duplex>;
  resize(opts: { h: number; w: number }): Promise<void>;
  /** Docker reports no exit code (`null`) until the process has ended. */
  inspect(): Promise<{ Running: boolean; ExitCode: number | null }>;
}

/**
 * Start a Docker exec with an HTTP Upgrade and return the hijacked socket.
 *
 * dockerode's `exec.start({ hijack: true })` listens for `req.on('upgrade')`,
 * but Bun's `node:http` polyfill fires `req.on('response')` with statusCode
 * 101 instead, so the upgrade callback never resolves. We do the upgrade by
 * hand over a raw TCP socket so the returned Duplex works in Bun.
 */
export interface ExecRawTcpResult {
  /** The hijacked TCP socket. Use directly as a Duplex for stdin/stdout. */
  socket: net.Socket;
  /** Bytes already received past the HTTP response (e.g. shell prompt). Empty if none. */
  initialBytes: Buffer;
}

export async function startExecRawTcp(
  host: string,
  port: number,
  execId: string,
  connectFn: (opts: { host: string; port: number }) => net.Socket = net.connect,
): Promise<ExecRawTcpResult> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ Detach: false, Tty: true });
    const httpReq =
      `POST /exec/${execId}/start HTTP/1.1\r\n` +
      `Host: ${host}:${port}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: Upgrade\r\n` +
      `Upgrade: tcp\r\n` +
      `\r\n` +
      body;

    const sock = connectFn({ host, port });
    let buffer = Buffer.alloc(0);
    let resolved = false;

    // Use a plain timer rather than sock.setTimeout: sock.setTimeout is an idle
    // timer that resets on each chunk and is harder to clear reliably across
    // Node/Bun versions. clearTimeout(id) always wins.
    const upgradeTimer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      sock.destroy();
      reject(new Error('Timeout waiting for Docker HTTP upgrade response'));
    }, 10_000);

    const settle = () => clearTimeout(upgradeTimer);

    const onError = (err: Error) => {
      if (resolved) return;
      resolved = true;
      settle();
      sock.destroy();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      if (resolved) return;
      buffer = Buffer.concat([buffer, chunk]);
      const idx = buffer.indexOf(Buffer.from('\r\n\r\n'));
      if (idx === -1) return;
      const headerStr = buffer.subarray(0, idx).toString('utf8');
      const remainder = buffer.subarray(idx + 4);
      const statusLine = headerStr.split('\r\n')[0];
      const match = /^HTTP\/1\.\d (\d+)/.exec(statusLine);
      if (!match) {
        onError(new Error(`Bad HTTP response: ${statusLine}`));
        return;
      }
      const status = Number(match[1]);
      if (status !== 101) {
        const error = new Error(`Expected 101 Switching Protocols, got ${status}: ${headerStr}`);
        onError(Object.assign(error, { statusCode: status }));
        return;
      }
      resolved = true;
      settle();
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      resolve({ socket: sock, initialBytes: remainder });
    };

    sock.once('connect', () => sock.write(httpReq));
    sock.on('data', onData);
    sock.on('error', onError);
    sock.once('close', () => {
      if (resolved) return;
      resolved = true;
      settle();
      reject(new Error('Docker TCP connection closed before HTTP upgrade completed'));
    });
    sock.once('end', () => {
      if (resolved) return;
      resolved = true;
      settle();
      sock.destroy();
      reject(new Error('Docker daemon closed connection before sending 101'));
    });
  });
}

interface ResizeMessage {
  type: 'resize';
  cols: number;
  rows: number;
}

/** The words for the user, and whether a retry could ever work: only a container with no shell at all is beyond one. */
export type ShellProbeFailure = { failure: string; retryIsUseless: boolean };

/** `startedAt` is when the container started, so that a later restart can be told from other ends of the shell. */
export type ShellProbe = { shell: string; startedAt: string } | ShellProbeFailure;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function dockerStatus(err: unknown): number | undefined {
  return err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : undefined;
}

function reasonForDockerError(err: unknown): string {
  // Docker answers 404 when the container is gone and 409 when it is stopped or paused.
  const status = dockerStatus(err);
  if (status === 404 || status === 409) return EXEC_CLOSE_REASON.containerNotRunning;
  // A container that is almost out of memory can fail before the shell runs: "procReady not received (possibly OOM-killed)".
  return errorMessage(err).includes('OOM-killed') ? EXEC_CLOSE_REASON.shellKilled : EXEC_CLOSE_REASON.startFailed;
}

async function readRunState(container: Pick<Dockerode.Container, 'inspect'>): Promise<{ canRunShell: boolean; startedAt: string }> {
  const { State } = await container.inspect();
  return { canRunShell: State.Running && !State.Paused, startedAt: State.StartedAt };
}

const CHECK_INTERVAL_MS = 50;

function nextCheck(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, CHECK_INTERVAL_MS); });
}

/** Runs `<shell> -c 'exit 0'` and returns its exit code, or null when `stop` ended the wait. */
async function runShellCheck(container: Dockerode.Container, shell: string, stop: () => boolean): Promise<number | null> {
  const exec = await container.exec({
    Cmd: [shell, '-c', 'exit 0'],
    AttachStdout: false,
    AttachStderr: false,
    AttachStdin: false,
    Tty: false,
  }) as unknown as ExecInstance;

  // Detach:true starts the process without attaching any stream and
  // returns immediately. hijack:true (the interactive mode) keeps the TCP
  // connection open waiting for muxed output, and with no outputs attached
  // the stream never emits 'end'.
  await (exec as unknown as { start(o: { Detach: boolean }): Promise<void> }).start({ Detach: true });

  // The shell needs a moment to run 'exit 0', longer when the host is busy.
  // Judging it before it has ended would skip a shell that works, so this
  // waits as long as Docker says it runs.
  let state = await exec.inspect();
  while (state.Running && !stop()) {
    await nextCheck();
    state = await exec.inspect();
  }
  return state.ExitCode;
}

/**
 * Like `runShellCheck`, but returns null as soon as the user leaves or the
 * container is stopped or paused. Docker doesn't answer calls about an exec
 * while its container is paused, so the container has to be asked meanwhile.
 */
async function checkShell(container: Dockerode.Container, shell: string, userLeft: () => boolean): Promise<number | null> {
  let ended = false;
  const watchContainer = async (): Promise<null> => {
    await nextCheck();
    while (!ended && !userLeft() && (await readRunState(container)).canRunShell) await nextCheck();
    return null;
  };
  try {
    return await Promise.race([runShellCheck(container, shell, () => ended), watchContainer()]);
  } finally {
    ended = true;
  }
}

/**
 * Finds a shell that works in the container by running `<shell> -c 'exit 0'`,
 * or says in words for the user why none does.
 *
 * `preferred` comes from the query string, so only names in
 * `ALLOWED_EXPLICIT_SHELLS` ever reach `container.exec`.
 *
 * @param userLeft - true once the user has closed the terminal, which ends the wait
 */
export async function probeShell(
  container: Dockerode.Container,
  preferred: string,
  userLeft: () => boolean,
): Promise<ShellProbe> {
  if (preferred !== 'auto' && !ALLOWED_EXPLICIT_SHELLS.has(preferred)) {
    return { failure: EXEC_CLOSE_REASON.startFailed, retryIsUseless: false };
  }

  try {
    const { startedAt } = await readRunState(container);
    let failure: ShellProbeFailure = { failure: missingShellReason(preferred), retryIsUseless: true };
    for (const shell of preferred === 'auto' ? PROBE_SHELLS : [preferred]) {
      let reason: string = EXEC_CLOSE_REASON.startFailed;
      try {
        const exitCode = await checkShell(container, shell, userLeft);
        if (userLeft()) return failure;
        if (exitCode === 0) return { shell, startedAt };
        if (exitCode !== null && COMMAND_MISSING_EXIT_CODES.includes(exitCode)) continue;
        console.error('exec probe: shell did not start', { shell, containerId: container.id, exitCode });
        if (exitCode === KILLED_EXIT_CODE) reason = EXEC_CLOSE_REASON.shellKilled;
      } catch (err) {
        const message = errorMessage(err);
        // A missing shell binary is an expected probe outcome (Docker answers 400
        // "OCI runtime exec failed: exec: \"bash\": executable file not found"),
        // not a daemon problem; only surface real failures as errors.
        if (message.includes(`exec: "${shell}": executable file not found`)) {
          console.info('exec probe: shell not present in container', {
            shell,
            containerId: container.id,
          });
          continue;
        }
        console.error('exec probe failed', { shell, containerId: container.id, err: message });
        reason = reasonForDockerError(err);
      }

      // Stopping, pausing or restarting the container also ends a check, so
      // the shell itself may be fine. Docker can report the end of the shell
      // a moment before that of the container.
      await nextCheck();
      const now = await readRunState(container);
      if (!now.canRunShell) return { failure: EXEC_CLOSE_REASON.containerNotRunning, retryIsUseless: false };
      if (now.startedAt !== startedAt) return await probeShell(container, preferred, userLeft);
      if (reason === EXEC_CLOSE_REASON.containerNotRunning) return { failure: reason, retryIsUseless: false };
      if (failure.failure !== EXEC_CLOSE_REASON.shellKilled) failure = { failure: reason, retryIsUseless: false };
    }
    return failure;
  } catch (err) {
    console.error('exec probe: container could not be read', { containerId: container.id, err: errorMessage(err) });
    return { failure: reasonForDockerError(err), retryIsUseless: false };
  }
}

/**
 * Why a terminal's connection to Docker ended. When something between the
 * agent and Docker cuts it, the shell in the container still runs. The socket
 * proxy does that after 10 minutes without traffic unless its TIMEOUT_CLIENT
 * and TIMEOUT_SERVER are 0.
 */
async function closeAfterStreamEnd(
  container: Pick<Dockerode.Container, 'inspect'>,
  startedAt: string,
  exec: Pick<ExecInstance, 'inspect'>,
  hadOutput: boolean,
): Promise<{ code: number; reason: string }> {
  try {
    const { Running, ExitCode } = await exec.inspect();
    if (Running) return { code: 1011, reason: EXEC_CLOSE_REASON.connectionLost };
    if (ExitCode === KILLED_EXIT_CODE && !hadOutput) {
      await nextCheck();
      const now = await readRunState(container);
      if (now.canRunShell && now.startedAt === startedAt) return { code: 1011, reason: EXEC_CLOSE_REASON.shellKilled };
    }
  } catch (err) {
    // 404 means the container was removed, and its shell with it.
    if (dockerStatus(err) !== 404) return { code: 1011, reason: EXEC_CLOSE_REASON.connectionLost };
  }
  return { code: 1000, reason: EXEC_CLOSE_REASON.shellExited };
}

/**
 * Process a single WebSocket message from the terminal client.
 *
 * JSON strings with `{ type: 'resize', cols, rows }` resize the PTY.
 * All other messages (binary Buffer or non-resize string) are forwarded
 * directly to the exec stream as stdin.
 *
 * @param message - Raw WebSocket message (string or Buffer)
 * @param stream - Writable exec stream (stdin to the container process)
 * @param exec - Dockerode exec instance used for PTY resize
 */
export async function handleExecMessage(
  message: string | Buffer,
  stream: Pick<Duplex, 'write'>,
  exec: Pick<ExecInstance, 'resize'>,
): Promise<void> {
  if (typeof message !== 'string') {
    try {
      stream.write(message);
    } catch (err) {
      console.error('Failed to write binary to exec stream:', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    // Not JSON; treat as raw stdin.
    try {
      stream.write(message);
    } catch (err) {
      console.error('Failed to write stdin to exec stream:', err instanceof Error ? err.message : String(err));
    }
    return;
  }

  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    (parsed as Partial<ResizeMessage>).type === 'resize'
  ) {
    const { cols, rows } = parsed as Partial<ResizeMessage>;
    if (Number.isFinite(cols) && Number.isFinite(rows)) {
      // Swallow resize failures: a transient Docker error must not cause the
      // resize JSON payload to be typed into the user's shell.
      try {
        await exec.resize({
          h: Math.max(1, Math.min(rows as number, 500)),
          w: Math.max(1, Math.min(cols as number, 500)),
        });
      } catch (err) {
        // resize is best-effort; the PTY keeps its previous size
        console.error(`Exec resize failed:`, err instanceof Error ? err.message : String(err));
      }
    }
    return;
  }

  // Valid JSON but not a resize message: forward as raw stdin (rare; user
  // could legitimately type JSON in their shell).
  try {
    stream.write(message);
  } catch (err) {
    console.error('Failed to write JSON stdin to exec stream:', err instanceof Error ? err.message : String(err));
  }
}

interface ExecSocketData {
  shell: string;
  cols: number;
  rows: number;
  execStream?: Duplex;
  execInstance?: ExecInstance;
}

interface WsHandle {
  send(data: Buffer | string): void;
  close(code: number, reason: string): void;
  readonly readyState: number;
  data: ExecSocketData;
}

/**
 * Open a TTY exec session inside a container and wire it to a WebSocket.
 *
 * Reads `ws.data.{ shell, cols, rows }`. If `shell` is `'auto'`, probes
 * bash/sh/ash in order. Closes the socket with the reason if no shell can
 * start.
 *
 * On success:
 * - Starts a TTY exec with the resolved shell.
 * - Sets initial PTY dimensions via exec.resize.
 * - Forwards exec stream `data` chunks to `ws.send`.
 * - Closes the socket when the exec stream ends: 1000 if the shell exited,
 *   1011 if it still runs or never started.
 * - Stores `execStream` and `execInstance` on `ws.data` so the caller's
 *   `message` and `close` handlers can forward stdin and handle cleanup.
 *
 * @param docker - Dockerode client
 * @param containerId - Target container ID or name
 * @param ws - Bun WebSocket handle with `data: ExecSocketData`
 */
export async function handleExecSocket(
  docker: Pick<Dockerode, 'getContainer'>,
  dockerHost: string,
  dockerPort: number,
  containerId: string,
  ws: WsHandle,
  startStream: (host: string, port: number, execId: string) => Promise<ExecRawTcpResult> =
    startExecRawTcp,
): Promise<void> {
  // Messages arriving before execStream is set on ws.data are silently dropped by
  // the Bun.serve message handler. This window is short (shell probe + exec start),
  // and the client typically isn't typing yet because the terminal is still painting.
  const { shell: preferredShell } = ws.data;
  // Math.min(NaN, 500) is NaN, which Docker rejects. Guard with isFinite and
  // fall back to xterm defaults so malformed cols/rows don't break the session.
  const cols = Number.isFinite(ws.data.cols) ? Math.max(1, Math.min(ws.data.cols, 500)) : 80;
  const rows = Number.isFinite(ws.data.rows) ? Math.max(1, Math.min(ws.data.rows, 500)) : 24;

  const container = docker.getContainer(containerId);
  // The WebSocket's close handler can only clean up a stream that is already on
  // ws.data. A user who leaves before that needs these checks, or a shell and
  // a Docker connection stay behind.
  const userLeft = () => ws.readyState !== WebSocket.OPEN;
  const probe = await probeShell(container, preferredShell, userLeft);
  if (userLeft()) return;

  if ('failure' in probe) {
    ws.close(probe.retryIsUseless ? RETRY_IS_USELESS : 1011, probe.failure);
    return;
  }
  const { shell, startedAt } = probe;

  try {
    const exec = await container.exec({
      Cmd: [shell],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Env: ['TERM=xterm-256color'],
    }) as unknown as ExecInstance;
    if (!exec.id) throw new Error('container.exec returned exec without id');

    // Use raw TCP HTTP upgrade rather than `exec.start({ hijack: true })`
    // because Bun's node:http fires 'response' for 101 instead of 'upgrade',
    // causing dockerode's hijack callback to hang forever.
    const { socket, initialBytes } = await startStream(dockerHost, dockerPort, exec.id);
    if (userLeft()) {
      // A shell keeps running when its connection closes, so tell it to exit first.
      // Without a listener, a connection that breaks meanwhile would end the agent.
      socket.on('error', () => socket.destroy());
      socket.end('exit\n', () => socket.destroy());
      return;
    }
    const stream: Duplex = socket;

    // Announce the resolved shell as a JSON text control frame so the client
    // can show e.g. `auto (sh)` in the shell picker. Sent before any binary
    // output; binary frames are terminal stdout/stderr. If this throws the
    // WS is already dead, so tear down the Docker socket and bail rather than
    // attaching listeners and starting the async iterator on an orphan exec.
    try {
      ws.send(JSON.stringify({ type: 'shell', name: shell } satisfies AgentExecShellFrame));
    } catch (err) {
      console.error(`Failed to announce shell for container ${containerId}:`, err instanceof Error ? err.message : String(err));
      socket.destroy();
      return;
    }

    // Wire up listeners before resize so exec output is never buffered without
    // a consumer. resize() is a separate HTTP round-trip that can be slow or
    // hang through a socket proxy; blocking on it would leave the stream
    // producing data with no listener attached.
    ws.data.execStream = stream;
    ws.data.execInstance = exec;

    let closed = false;
    let hadOutput = initialBytes.length > 0;

    const closeWithReason = async () => {
      if (closed || userLeft()) return;
      closed = true;
      const { code, reason } = await closeAfterStreamEnd(container, startedAt, exec, hadOutput);
      try { ws.close(code, reason); } catch { /* already closed */ }
    };

    // Forward bytes that arrived past the HTTP response (typical: shell prompt).
    // If the send throws, the WS is dead: destroy the Docker socket now rather
    // than relying on the async-iter loop to notice on its first chunk (which
    // may never arrive on a quiet shell), and skip the resize.
    if (initialBytes.length > 0) {
      try {
        ws.send(initialBytes);
      } catch (err) {
        console.error(`Failed to send initial bytes for container ${containerId}:`, err instanceof Error ? err.message : String(err));
        closed = true;
        socket.destroy();
        return;
      }
    }

    // Fire-and-forget the initial resize: PTY starts at Docker's default
    // (80x24) and jumps to the client's reported size once this resolves.
    void exec.resize({ h: rows, w: cols }).catch((e: Error) => {
      console.error(`Exec resize failed for ${containerId}:`, e.message);
    });

    // Use async iteration rather than the 'data' event listener. Bun's Node.js
    // compat layer doesn't reliably emit 'data' events on the raw TCP socket,
    // but Symbol.asyncIterator works on the same stream object.
    void (async () => {
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          if (closed) break;
          hadOutput = true;
          try {
            ws.send(chunk as Buffer);
          } catch (err) {
            // WS gone: stop iterating and destroy the Docker socket so the
            // upstream TCP connection doesn't leak waiting for the next chunk.
            console.error(`Failed to forward exec chunk for container ${containerId}:`, err instanceof Error ? err.message : String(err));
            closed = true;
            socket.destroy();
            break;
          }
        }
      } catch (err) {
        if (!closed) console.error(`Exec stream error for container ${containerId}:`, errorMessage(err));
      }
      await closeWithReason();
    })();

    // Keep the old event-listener stubs so ws.data.execStream.destroy() in the
    // close handler still terminates the loop above via the stream error path.
    stream.on('error', (err: Error) => {
      if (closed) return;
      console.error(`Exec stream error for container ${containerId}:`, err.message);
      void closeWithReason();
      stream.destroy();
    });
  } catch (err) {
    console.error(`Failed to start exec session for container ${containerId}:`, err);
    ws.close(1011, reasonForDockerError(err));
  }
}
