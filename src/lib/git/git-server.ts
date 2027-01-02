/**
 * Git HTTP smart protocol handlers.
 * Shells out to `git upload-pack` and `git receive-pack` via child_process.spawn().
 * Uses child_process (not Bun.spawn) for compatibility with Vite SSR dev mode
 * which runs under Node.js rather than Bun.
 */
import { spawn } from 'node:child_process';
import { readdir, rm, stat } from 'node:fs/promises';
import { receivePush } from '@/lib/git/stacks-repository';

const VALID_SERVICES = ['git-upload-pack', 'git-receive-pack'] as const;

/** 50 MB: git pack files for compose files and manifests should be well under this. */
const MAX_GIT_BODY_SIZE = 50 * 1024 * 1024;

/** 60 seconds: git operations on compose files should complete in milliseconds. */
const GIT_PROCESS_TIMEOUT_MS = 60_000;

/** Twice the time limit, so that a git process that is being ended is gone. */
const LEFTOVER_LOCK_AGE_MS = 2 * GIT_PROCESS_TIMEOUT_MS;

/**
 * Handle GET /info/refs?service=<service>
 * Returns ref advertisement for the requested service.
 */
export async function handleInfoRefs(
  repoPath: string,
  service: string,
): Promise<Response> {
  if (!VALID_SERVICES.includes(service as (typeof VALID_SERVICES)[number])) {
    return new Response('Invalid service', { status: 400 });
  }

  const { stdout, stderr, exitCode } = await spawnGit([service.replace('git-', ''), '--stateless-rpc', '--advertise-refs'], repoPath);

  if (exitCode !== 0) {
    console.error(`[GitServer] ${service} --advertise-refs failed:`, stderr);
    return new Response('Internal server error', { status: 500 });
  }

  // Smart HTTP protocol requires a pkt-line header before the advertisement
  const serviceLine = `# service=${service}\n`;
  const pktLine = pktLineEncode(serviceLine);
  const flush = '0000';

  const header = new TextEncoder().encode(pktLine + flush);
  const body = new Uint8Array(header.length + stdout.byteLength);
  body.set(header);
  body.set(new Uint8Array(stdout), header.length);

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': `application/x-${service}-advertisement`,
      'Cache-Control': 'no-cache',
    },
  });
}

/**
 * Handle POST /git-upload-pack (client clone/fetch).
 */
export async function handleUploadPack(
  repoPath: string,
  body: ReadableStream<Uint8Array> | null,
): Promise<Response> {
  const input = await readBody(body);
  return input ? runGitService('git-upload-pack', repoPath, input) : payloadTooLarge();
}

/** Handle POST /git-receive-pack (client push). */
export async function handleReceivePack(body: ReadableStream<Uint8Array> | null): Promise<Response> {
  // Read before the lock: the repository is checked when the lock is taken, and an upload can take minutes.
  const input = await readBody(body);
  return input ? receivePush(async (repoPath) => {
    await removeLeftoverLocks(repoPath);
    return await runGitService('git-receive-pack', repoPath, input);
  }) : payloadTooLarge();
}

/**
 * A git process that is cut off leaves its lock files behind, and git then refuses every later push.
 * Git holds a lock for milliseconds, and it is ended after GIT_PROCESS_TIMEOUT_MS. The second look is for a clock that was
 * set forward a moment ago, which makes a lock in use look old.
 */
export async function removeLeftoverLocks(repoPath: string, pause = () => new Promise<void>((r) => setTimeout(r, 500))): Promise<void> {
  try {
    const old = await findOldLocks(repoPath);
    if (old.size === 0) return;
    await pause();
    for (const [lock, written] of await findOldLocks(repoPath)) {
      if (old.get(lock) !== written) continue;
      await rm(lock, { force: true });
      console.info(`[GitServer] Removed ${lock}, which a git process that was cut off left behind`);
    }
  } catch (err) {
    console.error('[GitServer] Leftover lock files could not be removed:', err);
  }
}

/** The path of each lock that is too old to be in use, with the time it was written. */
async function findOldLocks(repoPath: string): Promise<Map<string, number>> {
  const refs = (await readdir(`${repoPath}/refs`, { recursive: true })).map((name) => `refs/${name}`);
  const old = new Map<string, number>();
  for (const name of ['HEAD.lock', 'packed-refs.lock', ...refs.filter((ref) => ref.endsWith('.lock'))]) {
    const lock = `${repoPath}/${name}`;
    const written = (await stat(lock).catch(() => null))?.mtimeMs;
    if (written !== undefined && Date.now() - written > LEFTOVER_LOCK_AGE_MS) old.set(lock, written);
  }
  return old;
}

/** Null when the body cannot be read, which in practice means it is over the size limit. */
async function readBody(body: ReadableStream<Uint8Array> | null): Promise<Buffer | null> {
  if (!body) return Buffer.alloc(0);
  try {
    return await streamToBuffer(body);
  } catch {
    return null;
  }
}

function payloadTooLarge(): Response {
  return new Response('Payload too large', { status: 413 });
}

async function runGitService(
  service: string,
  repoPath: string,
  input: Buffer,
): Promise<Response> {
  const { stdout, stderr, exitCode } = await spawnGit([service.replace('git-', ''), '--stateless-rpc'], repoPath, input);

  if (exitCode !== 0) {
    console.error(`[GitServer] ${service} failed (exit ${exitCode}):`, stderr);
    return new Response('Internal server error', { status: 500 });
  }

  return new Response(stdout, {
    status: 200,
    headers: {
      'Content-Type': `application/x-${service}-result`,
      'Cache-Control': 'no-cache',
    },
  });
}

/** Spawn a git process and collect stdout/stderr. Works in both Bun and Node.js. */
function spawnGit(
  args: string[],
  repoPath: string,
  stdinData?: Buffer,
): Promise<{ stdout: ArrayBuffer; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    // git refuses a repository owned by another user, which a restored clone or backup often is.
    // Without core.fsync, git reports a push as done before its files are on disk, and a power cut can leave them empty.
    const proc = spawn('git', ['-c', `safe.directory=${repoPath}`, '-c', 'core.fsync=committed', ...args, repoPath]);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      const timeoutErr = new Error(`Git process timed out after ${GIT_PROCESS_TIMEOUT_MS}ms: ${args.join(' ')}`);
      console.error('[git-server] spawnGit timeout:', timeoutErr.message);
      reject(timeoutErr);
    }, GIT_PROCESS_TIMEOUT_MS);

    proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    proc.on('error', (err) => {
      clearTimeout(timeout);
      console.error('[git-server] spawnGit process error:', err, { args });
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      const stdout = Buffer.concat(stdoutChunks);
      const stderr = Buffer.concat(stderrChunks).toString();
      resolve({
        stdout: stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength),
        stderr,
        exitCode: code ?? 1,
      });
    });

    // Guard against EPIPE: if git exits before draining stdin (malformed pack,
    // or the SIGKILL timeout fires while a large body is still writing), the
    // closed pipe emits an 'error' on the stream. Unhandled, a stream 'error'
    // throws as an uncaught exception and can crash the web process; the
    // 'close'/'error' handlers above still settle the promise.
    proc.stdin.on('error', (err) => {
      console.error('[git-server] spawnGit stdin error:', err);
    });
    if (stdinData) {
      proc.stdin.write(stdinData);
    }
    proc.stdin.end();
  });
}

/** Encode a string as a git pkt-line. */
function pktLineEncode(str: string): string {
  const length = str.length + 4;
  return length.toString(16).padStart(4, '0') + str;
}

async function streamToBuffer(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number = MAX_GIT_BODY_SIZE,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  let totalSize = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalSize += value.byteLength;
      if (totalSize > maxBytes) {
        reader.cancel();
        throw new Error('Request body too large');
      }
      chunks.push(value);
    }
  }

  return Buffer.concat(chunks);
}
