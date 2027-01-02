import type Dockerode from 'dockerode';
import { inspectWithTimeout, parseImageTag } from './agent-image';
import { deriveHealthWaitParams } from './self-update';

const FIRST_START_MS = 60_000;
const FIRST_INSPECT_ATTEMPTS = 40;
const POLL_MS = 3000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** After a reboot Docker ignores `depends_on`, so the agent can start before the socket proxy answers. */
async function inspectOnceDockerAnswers(docker: Dockerode, containerName: string): Promise<Dockerode.ContainerInspectInfo> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await inspectWithTimeout(docker, containerName);
    } catch (error) {
      if (attempt === FIRST_INSPECT_ATTEMPTS) throw error;
      await pause(POLL_MS);
    }
  }
}

/** An update creates the container from a digest. Compose creates it from the tag in `.env`. */
function wasJustCreatedByUpdate(info: Dockerode.ContainerInspectInfo): boolean {
  return info.Config.Image.includes('@')
    // On a later start the tag can point at a newer image that someone pulled but did not start yet.
    && Date.parse(info.State.StartedAt) - Date.parse(info.Created) < FIRST_START_MS;
}

async function waitUntilHealthy(
  docker: Dockerode,
  containerName: string,
  wait: { maxAttempts: number; intervalMs: number },
): Promise<boolean> {
  for (let attempt = 0; attempt < wait.maxAttempts; attempt++) {
    const status = await inspectWithTimeout(docker, containerName)
      .then((info) => info.State.Health?.Status)
      .catch(() => undefined);
    if (status === 'healthy') return true;
    if (status === 'unhealthy') return false;
    await pause(wait.intervalMs);
  }
  return false;
}

/**
 * An update downloads the new image by digest, so the tag in the host's `.env` still points at the old image.
 * Compose would start the old agent from that tag the next time it creates the container.
 * The new agent moves the tag itself, because the helper that replaces the container still runs the old agent's code.
 */
export async function moveTagToUpdatedImage(
  docker: Dockerode,
  containerName: string,
  hostImage: string | undefined,
): Promise<void> {
  const reference = hostImage?.trim();
  if (!reference || reference.includes('@')) return;
  const tag = parseImageTag(reference);
  if (!tag) return;

  let info: Dockerode.ContainerInspectInfo;
  try {
    info = await inspectOnceDockerAnswers(docker, containerName);
  } catch (error) {
    console.error(`Could not check whether an update created the container ${containerName}: ${messageOf(error)}`);
    return;
  }
  if (!wasJustCreatedByUpdate(info)) return;

  try {
    // An unhealthy agent is replaced by the old one, which needs the tag where it was.
    if (!(await waitUntilHealthy(docker, containerName, deriveHealthWaitParams(info.Config.Healthcheck)))) {
      throw new Error('this agent did not become healthy');
    }
    const repo = reference.endsWith(`:${tag}`) ? reference.slice(0, -(tag.length + 1)) : reference;
    await docker.getImage(info.Image).tag({ repo, tag });
    console.info(`${reference} now points at the updated agent on this host`);
  } catch (error) {
    console.error(
      `Could not point ${reference} at the updated agent: ${messageOf(error)}. Docker Compose can start the old agent again. To prevent that, make sure AGENT_IMAGE in the agent's .env names the new version, then run "docker compose pull" there.`,
    );
  }
}
