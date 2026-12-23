/**
 * Git HTTP smart protocol handlers.
 * Shells out to `git upload-pack` and `git receive-pack` via child_process.spawn(),
 * and uses isomorphic-git for ref resolution.
 * Uses child_process (not Bun.spawn) for compatibility with Vite SSR dev mode
 * which runs under Node.js rather than Bun.
 */
import git from 'isomorphic-git';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { changeStacksRepository } from '@/lib/git/stacks-repository';

const VALID_SERVICES = ['git-upload-pack', 'git-receive-pack'] as const;

/** 50 MB: git pack files for compose files and manifests should be well under this. */
const MAX_GIT_BODY_SIZE = 50 * 1024 * 1024;

/** 60 seconds: git operations on compose files should complete in milliseconds. */
const GIT_PROCESS_TIMEOUT_MS = 60_000;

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

  const { stdout, stderr, exitCode } = await spawnGit([service, '--stateless-rpc', '--advertise-refs'], repoPath);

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

export interface ReceivePackResult {
  response: Response;
  /** HEAD before this push, observed under the repo lock. */
  oldHead: string | null;
  /** HEAD after this push, observed under the repo lock. */
  newHead: string | null;
}

/**
 * Handle POST /git-receive-pack (client push).
 *
 * HEAD is captured before and after the receive-pack *inside* the repo lock so
 * the diff range reflects this push's own ref movement. Reading HEAD outside
 * the lock lets a concurrent push's ref update bleed in: a rejected non-ff push
 * would otherwise inherit the other push's newHead and re-trigger its deploy.
 */
export async function handleReceivePack(body: ReadableStream<Uint8Array> | null): Promise<ReceivePackResult> {
  // Read before the lock: the repository is checked when the lock is taken, and an upload can take minutes.
  const input = await readBody(body);
  if (!input) return { response: payloadTooLarge(), oldHead: null, newHead: null };
  return changeStacksRepository(async (repoPath) => {
    const oldHead = await getHeadOid(repoPath);
    const response = await runGitService('git-receive-pack', repoPath, input);
    const newHead = await getHeadOid(repoPath);
    return { response, oldHead, newHead };
  });
}

/**
 * Get HEAD ref before a receive-pack to enable post-receive diffing.
 */
export async function getHeadOid(repoPath: string): Promise<string | null> {
  try {
    return await git.resolveRef({ fs, gitdir: repoPath, ref: 'HEAD' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('Could not resolve') || message.includes('Could not find') || message.includes('resolve ref')) {
      return null;
    }
    console.error('[GitServer] Unexpected error resolving HEAD:', message);
    return null;
  }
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
  const { stdout, stderr, exitCode } = await spawnGit([service, '--stateless-rpc'], repoPath, input);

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
    const trustOwner = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: repoPath };
    const proc = spawn(args[0], [...args.slice(1), repoPath], { env: { ...process.env, ...trustOwner } });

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
