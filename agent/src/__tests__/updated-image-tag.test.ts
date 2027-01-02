import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type Dockerode from 'dockerode';
import { moveTagToUpdatedImage } from '../lib/updated-image-tag';

const REPO = 'ghcr.io/jaredglaser/homelab-manager-agent';
const BY_DIGEST = `${REPO}@sha256:${'a'.repeat(64)}`;
const IMAGE_ID = 'sha256:' + '1'.repeat(64);
const CREATED = '2027-01-02T05:00:00.123456789Z';

interface Setup {
  createdFrom?: string;
  startedAt?: string;
  health?: string[];
  tagError?: Error;
  failedInspects?: number;
}

function agentOnDocker({ createdFrom = BY_DIGEST, startedAt = '2027-01-02T05:00:01.5Z', health = ['healthy'], tagError, failedInspects = 0 }: Setup = {}) {
  const statuses = [...health];
  let inspects = 0;
  const tagImage = mock<(target: { repo: string; tag: string }) => Promise<void>>(() => (tagError ? Promise.reject(tagError) : Promise.resolve()));
  const getImage = mock<(id: string) => { tag: typeof tagImage }>(() => ({ tag: tagImage }));
  const docker = {
    getContainer: () => ({
      inspect: () => ++inspects <= failedInspects ? Promise.reject(new Error('getaddrinfo ENOTFOUND socket-proxy')) : Promise.resolve({
        Image: IMAGE_ID,
        Created: CREATED,
        Config: { Image: createdFrom },
        State: {
          StartedAt: startedAt,
          get Health() {
            return { Status: statuses.length > 1 ? statuses.shift() : statuses[0] };
          },
        },
      }),
    }),
    getImage,
  } as never as Dockerode;
  return { docker, getImage, tagImage };
}

describe('moveTagToUpdatedImage', () => {
  let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
  let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;
  let timeoutSpy: ReturnType<typeof spyOn<typeof globalThis, 'setTimeout'>>;

  beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    const realSetTimeout = globalThis.setTimeout;
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms: number) =>
      // The inspect limit must not fire, only the pause between two health checks.
      realSetTimeout(cb, ms > 3000 ? ms : 0)) as never);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    infoSpy.mockRestore();
    timeoutSpy.mockRestore();
  });

  test.each([
    [`${REPO}:0.4`, REPO, '0.4'],
    [REPO, REPO, 'latest'],
    ['localhost:5000/agent', 'localhost:5000/agent', 'latest'],
    ['localhost:5000/agent:main', 'localhost:5000/agent', 'main'],
  ])('points %s at the running image after an update', async (hostImage, repo, tag) => {
    const { docker, getImage, tagImage } = agentOnDocker();

    await moveTagToUpdatedImage(docker, 'hlm-agent', hostImage);

    expect(getImage).toHaveBeenCalledWith(IMAGE_ID);
    expect(tagImage.mock.calls).toEqual([[{ repo, tag }]]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('waits until the new agent is healthy', async () => {
    const { docker, tagImage } = agentOnDocker({ health: ['starting', 'starting', 'healthy'] });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(tagImage).toHaveBeenCalledTimes(1);
  });

  test.each([['unhealthy'], ['starting']])('leaves the tag alone when the new agent stays %s', async (status) => {
    const { docker, tagImage } = agentOnDocker({ health: [status] });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(tagImage).not.toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('did not become healthy');
  });

  test('moves the tag when the socket proxy answers only later', async () => {
    const { docker, tagImage } = agentOnDocker({ failedInspects: 5 });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(tagImage).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('logs nothing on an ordinary start before the socket proxy', async () => {
    const { docker, tagImage } = agentOnDocker({ createdFrom: `${REPO}:0.4`, failedInspects: 5 });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(tagImage).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test('does not claim there was an update when Docker never answers', async () => {
    const { docker } = agentOnDocker({ failedInspects: Infinity });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toStartWith('Could not check whether an update created the container');
  });

  test('logs why the tag could not be moved and does not throw', async () => {
    const { docker } = agentOnDocker({ tagError: new Error('403 Forbidden') });

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(String(errorSpy.mock.calls[0]?.[0])).toContain('403 Forbidden');
  });

  test.each([
    ['names a digest', BY_DIGEST],
    ['names a tag and a digest', `${REPO}:0.4@sha256:${'b'.repeat(64)}`],
    ['names no image', undefined],
  ])('makes no tag when .env %s', async (_case, hostImage) => {
    const { docker, tagImage } = agentOnDocker();

    await moveTagToUpdatedImage(docker, 'hlm-agent', hostImage);

    expect(tagImage).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['Compose created the container', { createdFrom: `${REPO}:0.4` }],
    ['the agent only restarted, because a newer image can wait under the tag', { startedAt: '2027-01-02T09:00:00Z' }],
  ])('leaves the tag alone when %s', async (_case, setup) => {
    const { docker, tagImage } = agentOnDocker(setup);

    await moveTagToUpdatedImage(docker, 'hlm-agent', `${REPO}:0.4`);

    expect(tagImage).not.toHaveBeenCalled();
  });
});
