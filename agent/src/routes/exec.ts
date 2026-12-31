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
        onError(new Error(`Expected 101 Switching Protocols, got ${status}: ${headerStr}`));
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

/**
 * Determine which shell binary is available in the container.
 *
 * When `preferred` is `'auto'`, probes bash, sh, and ash in that order by
 * running `<shell> -c 'exit 0'` with Tty:false and checking ExitCode. The
 * first shell that exits 0 is returned. Returns `''` when none succeed.
 *
 * When `preferred` is any other string, it must exactly match one of the
 * shells in `ALLOWED_EXPLICIT_SHELLS`; otherwise `''` is returned. The
 * whitelist prevents the query-string-provided `shell` from being a vehicle
 * for command injection via `container.exec({ Cmd: [shell] })`.
 *
 * @param container - Dockerode container instance
 * @param preferred - Shell name to use, or 'auto' to probe
 * @returns Resolved shell name, or '' if no supported shell found
 */
export async function probeShell(container: Dockerode.Container, preferred: string): Promise<string> {
  if (preferred !== 'auto') {
    return ALLOWED_EXPLICIT_SHELLS.has(preferred) ? preferred : '';
  }

  for (const shell of PROBE_SHELLS) {
    try {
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
      // Judging it before it has ended would skip a shell that works.
      const deadline = Date.now() + 5_000;
      let state = await exec.inspect();
      while (state.Running && Date.now() < deadline) {
        await new Promise<void>((r) => setTimeout(r, 50));
        state = await exec.inspect();
      }
      if (state.Running) {
        console.warn('exec probe deadline expired (still running after 5s)', {
          shell,
          containerId: container.id,
        });
      } else if (state.ExitCode === 0) {
        return shell;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A missing shell binary is an expected probe outcome (Docker answers 400
      // "OCI runtime exec failed: exec: \"bash\": executable file not found"),
      // not a daemon problem; only surface real failures as errors.
      if (message.includes(`exec: "${shell}": executable file not found`)) {
        console.info('exec probe: shell not present in container', {
          shell,
          containerId: container.id,
        });
      } else {
        console.error('exec probe failed', {
          shell,
          containerId: container.id,
          err: message,
        });
      }
    }
  }

  return '';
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
 * bash/sh/ash in order. Closes the socket with 1011 if no shell is found.
 *
 * On success:
 * - Starts a TTY exec with the resolved shell.
 * - Sets initial PTY dimensions via exec.resize.
 * - Forwards exec stream `data` chunks to `ws.send`.
 * - Closes the socket (1000) when the exec stream ends.
 * - Closes the socket (1011) on exec stream error.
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
  const shell = await probeShell(container, preferredShell);
  if (userLeft()) return;

  if (shell === '') {
    ws.close(1011, 'No supported shell found in container');
    return;
  }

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
        if (!closed) {
          closed = true;
          console.error(`Exec stream error for container ${containerId}:`, err instanceof Error ? err.message : String(err));
          try { ws.close(1011, 'Exec stream error'); } catch { /* already closed */ }
        }
        return;
      }
      if (!closed) {
        closed = true;
        try { ws.close(1000, 'Shell exited'); } catch { /* already closed */ }
      }
    })();

    // Keep the old event-listener stubs so ws.data.execStream.destroy() in the
    // close handler still terminates the loop above via the stream error path.
    stream.on('error', (err: Error) => {
      if (closed) return;
      closed = true;
      console.error(`Exec stream error for container ${containerId}:`, err.message);
      try { ws.close(1011, 'Exec stream error'); } catch { /* already closed */ }
      stream.destroy();
    });
  } catch (err) {
    console.error(`Failed to start exec session for container ${containerId}:`, err);
    ws.close(1011, 'Failed to start exec session');
  }
}
