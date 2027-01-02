import Dockerode from 'dockerode';
import { accessSync, constants, statSync } from 'node:fs';
import { agentEnv } from './env';
import { authenticateRequest } from './middleware';
import { handleHealth, handleInfo } from './routes/health';
import { handleStatsStream } from './routes/stats';
import { handleLogStream } from './routes/logs';
import { handleStackDeploy, handleStackUpdate, handleStackTeardown, handleStackCancel, handleStackRestart, handleStackStart, handleStackStop, handleStackStatus, handleStackInventory, handleGetStackCompose } from './routes/stacks';
import { handleContainerEvents } from './routes/containers-events';
import { handleContainerStart, handleContainerStop, handleContainerRestart } from './routes/containers';
import { createAgentImageResolver, resolveRunningAgentDigest } from './lib/agent-image';
import { handleExecSocket, handleExecMessage } from './routes/exec';
import { handleAgentUpdate } from './routes/agent-update';
import { handleTlsChallenge, handleTlsEnroll, HTTP_ENROLLMENT_ALLOWED_PATHS_TEXT, isFileReadable, resolveTlsStartup } from './lib/tls-enroll';
import { createFetchHandler, type ExecWebSocketData } from './lib/request-handler';
import { certificateFingerprint } from './lib/cert-fingerprint';
import { scheduleSelfRestart } from './lib/self-restart';
import { moveTagToUpdatedImage } from './lib/updated-image-tag';

const PORT = Number(agentEnv.AGENT_PORT);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`Invalid AGENT_PORT: '${agentEnv.AGENT_PORT}'. Must be an integer between 1 and 65535.`);
  process.exit(1);
}
const STACKS_DIR = agentEnv.STACKS_DIR;
const AGENT_CONTAINER_NAME = agentEnv.AGENT_CONTAINER_NAME;
const AGENT_TRUSTED_PUBKEY_FILE = agentEnv.AGENT_TRUSTED_PUBKEY_FILE;
const AGENT_TRUSTED_PUBKEY_ENV = agentEnv.AGENT_TRUSTED_PUBKEY;
// Managed host name; manager JWTs carry it as aud, so a token minted for
// another host is rejected even if the keypair was reused.
const configuredHostName = agentEnv.AGENT_HOST_NAME;
if (!configuredHostName) {
  console.error('AGENT_HOST_NAME environment variable is required');
  process.exit(1);
}
const AGENT_HOST_NAME: string = configuredHostName;
const DOCKER_HOST = agentEnv.DOCKER_HOST;

let trustedPubkeyJson: string;
if (AGENT_TRUSTED_PUBKEY_FILE) {
  const file = Bun.file(AGENT_TRUSTED_PUBKEY_FILE);
  const POLL_INTERVAL_MS = 1000;
  const POLL_TIMEOUT_MS = 60_000;
  let waited = 0;
  while (!(await file.exists())) {
    if (waited === 0) console.info(`Waiting for AGENT_TRUSTED_PUBKEY_FILE: ${AGENT_TRUSTED_PUBKEY_FILE}`);
    if (waited >= POLL_TIMEOUT_MS) {
      console.error(`AGENT_TRUSTED_PUBKEY_FILE not found after ${POLL_TIMEOUT_MS / 1000}s: ${AGENT_TRUSTED_PUBKEY_FILE}`);
      process.exit(1);
    }
    if (waited > 0 && waited % 10_000 === 0) {
      console.info(`Still waiting for AGENT_TRUSTED_PUBKEY_FILE (${waited / 1000}s elapsed)...`);
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    waited += POLL_INTERVAL_MS;
  }
  try {
    trustedPubkeyJson = (await file.text()).trim();
  } catch (err) {
    console.error(`Failed to read AGENT_TRUSTED_PUBKEY_FILE '${AGENT_TRUSTED_PUBKEY_FILE}': ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else if (AGENT_TRUSTED_PUBKEY_ENV) {
  trustedPubkeyJson = AGENT_TRUSTED_PUBKEY_ENV.trim();
} else {
  console.error('AGENT_TRUSTED_PUBKEY or AGENT_TRUSTED_PUBKEY_FILE environment variable is required');
  process.exit(1);
}

if (trustedPubkeyJson === '') {
  console.error('AGENT_TRUSTED_PUBKEY is empty after trimming');
  process.exit(1);
}

const { loadTrustedPublicKey } = await import('./lib/jwt-auth');
let TRUSTED_PUBKEY: CryptoKey;
try {
  TRUSTED_PUBKEY = await loadTrustedPublicKey(trustedPubkeyJson);
} catch (err) {
  console.error(`Failed to parse AGENT_TRUSTED_PUBKEY: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const TLS_CERT_PATH = agentEnv.TLS_CERT_PATH;
const TLS_KEY_PATH = agentEnv.TLS_KEY_PATH;
// Neither path means this agent serves plain HTTP by configuration and never reads a certificate.
const tlsConfigured = Boolean(TLS_CERT_PATH && TLS_KEY_PATH);

const tlsDecision = resolveTlsStartup(TLS_CERT_PATH, TLS_KEY_PATH, isFileReadable);
if (tlsDecision.mode === 'fatal') {
  console.error(tlsDecision.error);
  process.exit(1);
}
if (tlsDecision.mode === 'http' && tlsDecision.warning) console.warn(tlsDecision.warning);
if (tlsDecision.mode === 'http' && tlsDecision.restricted) {
  console.warn(`Plain HTTP is restricted to ${HTTP_ENROLLMENT_ALLOWED_PATHS_TEXT} until a certificate is enrolled.`);
}

const tlsConfig = tlsDecision.mode === 'tls'
  ? { cert: Bun.file(tlsDecision.certPath), key: Bun.file(tlsDecision.keyPath) }
  : undefined;

if (tlsDecision.mode === 'tls') {
  // Printed for the operator to compare with what the dashboard shows after enrolling this host.
  console.info(
    `TLS certificate fingerprint: ${certificateFingerprint(await Bun.file(tlsDecision.certPath).text())}`,
  );
}

let docker: Dockerode | null = null;
let dockerHostname = '';
let dockerPortNum = 0;
if (DOCKER_HOST) {
  let dockerUrl: URL;
  try {
    dockerUrl = new URL(DOCKER_HOST.replace('tcp://', 'http://'));
  } catch {
    console.error(`Invalid DOCKER_HOST URL: '${DOCKER_HOST}'. Expected format: tcp://host:port`);
    process.exit(1);
  }
  const isHttps = dockerUrl.protocol === 'https:';
  dockerPortNum = Number(dockerUrl.port) || (isHttps ? 2376 : 2375);
  dockerHostname = dockerUrl.hostname;
  docker = new Dockerode({
    host: dockerHostname,
    port: dockerPortNum,
    protocol: isHttps ? 'https' : 'http',
  });
}

const resolveAgentImage = createAgentImageResolver(docker, AGENT_CONTAINER_NAME, agentEnv.AGENT_IMAGE);

if (!docker) {
  console.error('Docker is not configured. Set DOCKER_HOST to the Docker socket proxy the agent reads. ZFS is no longer read through the agent: add the machine as a ZFS node on the Hosts page.');
  process.exit(1);
}

/**
 * Match a request to its route handler. Returns a Response if matched, or null for 404.
 */
function matchRoute(request: Request, url: URL): Promise<Response> | Response | null {
  if (url.pathname === '/health' && request.method === 'GET') return handleHealth(docker);
  if (url.pathname === '/info' && request.method === 'GET') return handleInfo(docker, resolveAgentImage, () => resolveRunningAgentDigest(docker, AGENT_CONTAINER_NAME));
  if (url.pathname === '/auth/verify' && request.method === 'GET') return Response.json({ status: 'ok' });

  if (docker) {
    if (url.pathname === '/stats/stream' && request.method === 'GET') return handleStatsStream(docker, request);

    const logsMatch = /^\/logs\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/.exec(url.pathname);
    if (logsMatch && request.method === 'GET') return handleLogStream(docker, logsMatch[1], request);

    if (url.pathname === '/containers/events' && request.method === 'GET') return handleContainerEvents(docker, request);

    const containerControlMatch = /^\/containers\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/([a-z]+)$/.exec(url.pathname);
    if (containerControlMatch && request.method === 'POST') {
      const [, containerId, action] = containerControlMatch;
      if (action === 'start') return handleContainerStart(docker, containerId, request);
      if (action === 'stop') return handleContainerStop(docker, containerId, request);
      if (action === 'restart') return handleContainerRestart(docker, containerId, request);
    }
    if (url.pathname === '/stacks/deploy' && request.method === 'POST') return handleStackDeploy(request, STACKS_DIR);
    if (url.pathname === '/stacks/update' && request.method === 'POST') return handleStackUpdate(request, STACKS_DIR);
    if (url.pathname === '/stacks/teardown' && request.method === 'POST') return handleStackTeardown(request, STACKS_DIR);
    if (url.pathname === '/stacks/cancel' && request.method === 'POST') return handleStackCancel(request);
    if (url.pathname === '/stacks/restart' && request.method === 'POST') return handleStackRestart(request, STACKS_DIR);
    if (url.pathname === '/stacks/start' && request.method === 'POST') return handleStackStart(request, STACKS_DIR);
    if (url.pathname === '/stacks/stop' && request.method === 'POST') return handleStackStop(request, STACKS_DIR);
    if (url.pathname === '/stacks/status' && request.method === 'GET') return handleStackStatus(STACKS_DIR);
    if (url.pathname === '/stacks/inventory' && request.method === 'GET') return handleStackInventory(STACKS_DIR);
    if (url.pathname === '/stacks/compose' && request.method === 'GET') return handleGetStackCompose(request, STACKS_DIR);
  }

  if (url.pathname === '/agent/update' && request.method === 'POST') {
    return handleAgentUpdate(docker, AGENT_CONTAINER_NAME, PORT, request);
  }

  if (url.pathname === '/tls/challenge' && request.method === 'GET') {
    return handleTlsChallenge(tlsConfigured);
  }

  if (url.pathname === '/tls/enroll' && request.method === 'POST') {
    // Restricted mode only: the gate 403s the manager's restart request, so the agent restarts itself.
    const scheduleRestart = tlsDecision.mode === 'http' && tlsDecision.restricted
      ? () => scheduleSelfRestart(docker, AGENT_CONTAINER_NAME)
      : undefined;
    return handleTlsEnroll(request, {
      stacksDir: STACKS_DIR,
      trustedPublicKey: TRUSTED_PUBKEY,
      hostName: AGENT_HOST_NAME,
      tlsConfigured,
      scheduleRestart,
    });
  }

  return null;
}

Bun.serve<ExecWebSocketData>({
  port: PORT,
  tls: tlsConfig,
  websocket: {
    // An interactive TTY exec session must not time out on idle: the user can
    // sit at a prompt for many minutes without typing. Bun's default 120s
    // would close the socket from under them. 0 disables the timeout.
    idleTimeout: 0,
    async open(ws) {
      if (!docker) { ws.close(1011, 'Docker not available'); return; }
      await handleExecSocket(docker, dockerHostname, dockerPortNum, ws.data.containerId, ws as Parameters<typeof handleExecSocket>[4]);
    },
    async message(ws, message) {
      if (!ws.data.execStream || !ws.data.execInstance) return;
      await handleExecMessage(
        message as string | Buffer,
        ws.data.execStream,
        ws.data.execInstance,
      );
    },
    close(ws) {
      ws.data.execStream?.destroy();
    },
  },
  fetch: createFetchHandler({
    authenticate: (headers, pathname) => authenticateRequest(headers, TRUSTED_PUBKEY, pathname, AGENT_HOST_NAME),
    restrictedPlainHttp: tlsDecision.mode === 'http' && tlsDecision.restricted,
    dockerAvailable: docker !== null,
    matchRoute,
  }),
});

if (docker) console.info(`Docker capability: enabled (${DOCKER_HOST})`);
else console.info('Docker capability: disabled (DOCKER_HOST not set)');
console.info(`Using stacks directory: ${STACKS_DIR}`);
let stacksStat: ReturnType<typeof statSync> | null = null;
try {
  stacksStat = statSync(STACKS_DIR);
} catch {
  stacksStat = null;
}
if (!stacksStat?.isDirectory()) {
  console.warn(
    `Stacks directory '${STACKS_DIR}' does not exist or is not a directory; deployed stack files will not persist across agent container recreation. Ensure a volume or bind mount covers this path.`,
  );
} else {
  try {
    accessSync(STACKS_DIR, constants.W_OK);
  } catch {
    // Docker auto-creates a missing bind-mount host dir as root, which passes the
    // stat above but makes every stack deploy fail with EACCES at write time.
    console.warn(
      `Stacks directory '${STACKS_DIR}' is not writable by this process; stack deploys will fail until the host directory is owned or chowned for the agent user.`,
    );
  }
}
console.info(`Agent listening on port ${PORT} (${tlsConfig ? 'HTTPS' : 'HTTP'})`);

void moveTagToUpdatedImage(docker, AGENT_CONTAINER_NAME, agentEnv.AGENT_IMAGE);
