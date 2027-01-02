import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { InsertDeployParams } from '@/lib/database/repositories/deploy-repository';
import type { DeployRequest } from '@/lib/deploy/types';
import { commitFiles, initBareRepo } from '@/lib/git/repo';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { queueChangedStacks } from '../post-receive-handler';

const MANIFEST = `stacks:
  plex:
    host: alpha
    autoDeploy: true
  jellyfin:
    host: beta
    autoDeploy: false
  lost:
    host: gone
    autoDeploy: true
`;

const refusal = (code: string) => Object.assign(new Error('refused'), { code });

describe('queueChangedStacks', () => {
  let testDir: string;
  let repoPath: string;
  let infoSpy: Mock<typeof console.info>;
  let errorSpy: Mock<typeof console.error>;
  let queue: DeployRequest[];
  let entries: Array<InsertDeployParams & { message?: string | null }>;
  let notified: unknown[][];

  const deployRepo = {
    enqueueDeploy: (request: DeployRequest) => {
      if (request.host === 'gone') return Promise.resolve(false);
      queue.push(request);
      return Promise.resolve(true);
    },
    insertDeploy: (params: InsertDeployParams) => params.host === 'gone' ? Promise.reject(refusal('23503')) : Promise.resolve(entries.push(params)),
    updateStatus: (id: number, _status: string, message?: string | null) => {
      entries[id - 1].message = message;
      return Promise.resolve();
    },
    notifyStackChange: (...args: unknown[]) => {
      notified.push(args);
      return Promise.resolve();
    },
  };

  const commit = (files: Record<string, string>) => commitFiles(repoPath, () => ({
    files: Object.entries(files).map(([path, content]) => ({ path, content })),
    message: 'change',
    author: { name: 'test', email: 'test@test.com' },
  }));

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-handler-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    queue = [];
    entries = [];
    notified = [];
  });

  afterEach(() => {
    infoSpy.mockRestore();
    errorSpy.mockRestore();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('queues every changed stack with its files at the pushed commit, also one that waits for approval', async () => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/docker-compose.yml': 'v1', 'jellyfin/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/docker-compose.yml': 'v2', 'jellyfin/docker-compose.yml': 'v3' });

    const queued = await queueChangedStacks(repoPath, before, after, deployRepo);

    const shared = { commitSha: after, envContent: '', action: 'deploy', trigger: 'git_push' };
    const byStack = <T extends { stack: string }>(stacks: T[]) => [...stacks].sort((a, b) => a.stack.localeCompare(b.stack));
    expect(byStack(queue)).toEqual([
      { ...shared, stack: 'jellyfin', host: 'beta', composeContent: 'v3', autoApproved: false },
      { ...shared, stack: 'plex', host: 'alpha', composeContent: 'v2', autoApproved: true },
    ] as DeployRequest[]);
    expect(byStack(queued)).toEqual([
      { stack: 'jellyfin', host: 'beta', autoApproved: false },
      { stack: 'plex', host: 'alpha', autoApproved: true },
    ]);
    expect(notified.sort()).toEqual([['jellyfin', 'beta', undefined], ['plex', 'alpha', undefined]]);
    expect(entries).toEqual([]);
  });

  it('queues nothing for a push that changes only the manifest', async () => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/docker-compose.yml': 'v1' });
    const after = await commit({ 'manifest.yaml': MANIFEST.replace('true', 'false') });
    expect(await queueChangedStacks(repoPath, before, after, deployRepo)).toEqual([]);
    expect(queue).toEqual([]);
  });

  it('queues nothing and logs why when the pushed commit has no manifest', async () => {
    const before = await commit({ 'plex/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/docker-compose.yml': 'v2' });
    expect(await queueChangedStacks(repoPath, before, after, deployRepo)).toEqual([]);
    expect(errorSpy.mock.calls).toEqual([[expect.stringContaining(`${before}..${after}`), expect.any(Error)]]);
  });

  it('records a failed deploy for a stack without a compose file, and still queues the others', async () => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/README.md': 'v1', 'jellyfin/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/README.md': 'v2', 'jellyfin/docker-compose.yml': 'v2' });

    const queued = await queueChangedStacks(repoPath, before, after, deployRepo);

    expect(queued.map(({ stack }) => stack)).toEqual(['jellyfin']);
    const message: unknown = expect.stringContaining('plex/docker-compose.yml');
    expect(entries).toEqual([{
      stack: 'plex', host: 'alpha', commitSha: after, composeHash: '', envHash: '', status: 'failed', trigger: 'git_push', action: 'deploy', message,
    }] as typeof entries);
    expect(notified).toContainEqual(['plex', 'alpha', { deployId: 1, status: 'failed', action: 'deploy', trigger: 'git_push', message }]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to read compose file'), expect.any(Error));
  });

  it('records a failed deploy for a compose file in UTF-16', async () => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/docker-compose.yml': 's\0e\0r\0v\0i\0c\0e\0s\0' });
    expect(await queueChangedStacks(repoPath, before, after, deployRepo)).toEqual([]);
    expect(queue).toEqual([]);
    expect(entries.map(({ message }) => message)).toEqual([
      'The compose file for plex is not a UTF-8 text file. Save plex/docker-compose.yml as UTF-8, then push again.',
    ]);
  });

  it.each([
    ['on an unknown host', { 'lost/docker-compose.yml': 'v2' }, 'there is no host "gone"'],
    ['on an unknown host and without a compose file', { 'lost/README.md': 'v2' }, 'The database refused the deploy of lost on gone'],
  ])('leaves out a stack %s, and still queues the others', async (_which, files, logged) => {
    const before = await commit({ 'manifest.yaml': MANIFEST });
    const after = await commit({ ...files, 'plex/docker-compose.yml': 'v2' });
    expect((await queueChangedStacks(repoPath, before, after, deployRepo)).map(({ stack }) => stack)).toEqual(['plex']);
    expect(errorSpy.mock.calls.map(([line]) => String(line))).toContainEqual(expect.stringContaining(logged) as string);
  });

  it.each([
    ['does not answer', new Error('connection lost')],
    ['is not migrated yet', refusal('42703')],
  ])('throws when the database %s, so that the push is finished later', async (_when, error) => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/docker-compose.yml': 'v2' });
    const broken = { ...deployRepo, enqueueDeploy: () => Promise.reject(error) };
    const failure = await queueChangedStacks(repoPath, before, after, broken).then(() => null, (err: unknown) => err);
    expect(failure).toBe(error);
  });

  it('queues the stack also when open pages cannot be told', async () => {
    const before = await commit({ 'manifest.yaml': MANIFEST, 'plex/docker-compose.yml': 'v1' });
    const after = await commit({ 'plex/docker-compose.yml': 'v2' });
    const silent = { ...deployRepo, notifyStackChange: () => Promise.reject(new Error('connection lost')) };
    expect(await queueChangedStacks(repoPath, before, after, silent)).toHaveLength(1);
  });
});
