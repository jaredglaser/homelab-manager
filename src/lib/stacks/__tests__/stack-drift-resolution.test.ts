import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStackInventoryEntry, AgentStackInventoryError } from '@homelab-manager/agent/types';
import type { DeployRecord, DeployRequest } from '@/lib/deploy/types';
import type { DeployPipeline } from '@/lib/deploy/pipeline';
import * as gitConfig from '@/lib/config/git-config';
import * as pipelineFactory from '@/lib/deploy/pipeline-factory';
import * as repoModule from '@/lib/git/repo';
import { initBareRepo, commitFiles, listFilesInRepo, readFileFromRepo } from '@/lib/git/repo';
import { getHeadOid } from '@/lib/git/git-server';
import { ensureRepoInitialized } from '@/lib/git/init-repo';
import { CHANGED_REPOSITORY_MESSAGE, LOST_REPOSITORY_MESSAGE } from '@/lib/stacks/stack-drift-service';
import { MANIFEST, composePath } from '@/lib/stacks/stack-repo-layout';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { mockModule } from '@/lib/test/mock-module';

const AGENT_COMPOSE = 'services:\n  plex:\n    image: plex:host-only\n';
const REPO_COMPOSE = 'services:\n  plex:\n    image: plex:repo\n';

/** Ordered log of every side effect the resolution reaches, so ordering assertions do not depend on mock call counts alone. */
let events: string[] = [];
let inventory: AgentStackInventoryEntry[] = [];
let inventoryErrors: AgentStackInventoryError[] = [];
let composeResponse: () => Promise<{ stack: string; composeContent: string; composeHash: string }>;
let teardownResponse: () => Promise<{ success: boolean; logs: string }>;
let latestDeploys: DeployRecord[] = [];
let supersededCommits: string[] = [];
let agentConstructions = 0;
let privateKeyDecrypts = 0;

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({ ...real, 
  databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => ({}) }) },
}));

mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({ ...real, 
  loadDatabaseConfig: () => ({}),
}));

mockModule<typeof import('@/lib/database/repositories/deploy-repository')>('@/lib/database/repositories/deploy-repository', (real) => ({ ...real, 
  DeployRepository: class {
    getLatestDeployPerStack = () => Promise.resolve(latestDeploys);
    getDeployedCommits = () => Promise.resolve([...latestDeploys.map((deploy) => deploy.commitSha), ...supersededCommits]);
  },
}));

const MANAGED_HOSTS = [
  { name: 'alpha', agentUrl: 'http://alpha:3001', capabilities: { docker: true } },
  { name: 'gamma', agentUrl: 'http://gamma:3001', capabilities: { docker: false } },
];

mockModule<typeof import('@/lib/database/repositories/host-repository')>('@/lib/database/repositories/host-repository', (real) => ({ ...real, 
  HostRepository: class {
    findAll = () => Promise.resolve(MANAGED_HOSTS);
    findByName = (name: string) => Promise.resolve(MANAGED_HOSTS.find((host) => host.name === name) ?? null);
  },
}));

mockModule<typeof import('@/lib/clients/agent-client')>('@/lib/clients/agent-client', (real) => ({ ...real, 
  AgentClient: class {
    constructor() {
      agentConstructions++;
    }
    getStackInventory = () => {
      events.push('inventory');
      return Promise.resolve({ stacks: inventory, errors: inventoryErrors });
    };
    getStackCompose = () => {
      events.push('compose');
      return composeResponse();
    };
    teardown = () => {
      events.push('teardown');
      return teardownResponse();
    };
  },
}));

mockModule<typeof import('@/lib/database/repositories/agent-keypairs-repository')>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({ ...real, 
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = () => {
      privateKeyDecrypts++;
      return Promise.resolve({ kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' });
    };
  },
}));

mockModule<typeof import('@/lib/crypto/agent-jwt')>('@/lib/crypto/agent-jwt', (real) => ({ ...real,  signAgentJwt: () => Promise.resolve('jwt') }));
mockModule<typeof import('@/lib/crypto/master-key')>('@/lib/crypto/master-key', (real) => ({ ...real,  loadMasterKeyring: () => Promise.resolve({}) }));

function deployRecord(commitSha: string, overrides?: Partial<DeployRecord>): DeployRecord {
  return {
    id: 1,
    stack: 'plex',
    host: 'alpha',
    commitSha,
    composeHash: 'compose-hash',
    envHash: 'env-hash',
    status: 'succeeded',
    trigger: 'ui',
    action: 'deploy',
    forceRecreate: false,
    logs: null,
    createdAt: new Date('2026-05-01T00:00:00Z'),
    startedAt: null,
    postSuccess: null,
    ...overrides,
  };
}

/** sha256 of the compose the fake agent serves, so inventory hashes can agree or disagree with the repo on purpose. */
async function hashOf(content: string): Promise<string> {
  const { computeHash } = await import('@/lib/deploy/change-detection');
  return computeHash(content);
}

describe('resolveStackDriftItem', () => {
  let testDir: string;
  let repoPath: string;
  let headSha: string;
  let loadGitConfigSpy: ReturnType<typeof spyOn>;
  let createDeployPipelineSpy: ReturnType<typeof spyOn>;
  let executeMock: ReturnType<typeof mock>;

  beforeEach(async () => {
    events = [];
    inventory = [];
    inventoryErrors = [];
    latestDeploys = [];
    supersededCommits = [];
    agentConstructions = 0;
    privateKeyDecrypts = 0;
    composeResponse = () =>
      Promise.resolve({ stack: 'plex', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' });
    teardownResponse = () => Promise.resolve({ success: true, logs: 'down' });

    testDir = mkdtempSync(join(getTestTmpDir(), 'drift-resolve-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    headSha = await commitFiles(repoPath, () => ({
      files: [
        { path: MANIFEST, content: 'stacks:\n  plex:\n    host: alpha\n    autoDeploy: false\n' },
        { path: composePath('plex'), content: REPO_COMPOSE },
      ],
      message: 'seed',
      author: { name: 'test', email: 'test@test.com' },
    }));

    loadGitConfigSpy = spyOn(gitConfig, 'loadGitConfig').mockReturnValue({
      reposDir: testDir,
      repoName: 'test',
      repoPath,
    });

    executeMock = mock((request: DeployRequest) => {
      events.push('deploy');
      return Promise.resolve({ deployId: 42, status: 'succeeded' as const, logs: `deployed ${request.stack}` });
    });
    createDeployPipelineSpy = spyOn(pipelineFactory, 'createDeployPipeline').mockResolvedValue({
      pipeline: { execute: (request: DeployRequest) => executeMock(request) } as unknown as DeployPipeline,
      deployRepo: {} as never,
      stackRepoWriter: {} as never,
    });
  });

  afterEach(() => {
    loadGitConfigSpy.mockRestore();
    createDeployPipelineSpy.mockRestore();
    rmSync(testDir, { recursive: true, force: true });
  });

  async function recoveryFiles(): Promise<string[]> {
    return (await listFilesInRepo(repoPath)).filter((path) => path.startsWith('.drift-recovery/'));
  }

  describe('before the first commit', () => {
    beforeEach(async () => {
      rmSync(repoPath, { recursive: true, force: true });
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
    });

    test.each<[string, () => Promise<void>]>([
      ['the repo folder does not exist', () => Promise.resolve()],
      ['the repo has no commits', () => initBareRepo(repoPath)],
    ])('lists host stacks as untracked and adopts one when %s', async (_label, setUpRepo) => {
      await setUpRepo();
      const existedBefore = existsSync(repoPath);
      const { scanStackDrift, resolveStackDriftItem, getStackSummaries } = await import('@/lib/stacks/stack-service');

      const before = await scanStackDrift();
      expect(before.items).toMatchObject([{ kind: 'untracked', host: 'alpha', stack: 'plex' }]);
      expect(before.items).toHaveLength(1);
      expect(existsSync(repoPath)).toBe(existedBefore);

      const result = await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'untracked', resolution: 'trust_agent' });
      expect(result.commitSha).toBeString();
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(AGENT_COMPOSE);

      const after = await scanStackDrift();
      expect(after.items).toEqual([]);
      expect(await getStackSummaries()).toMatchObject([{ name: 'plex', host: 'alpha' }]);
    });

    test('archives the host copy as the first commit when the stack is torn down instead', async () => {
      const { scanStackDrift, resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'untracked', resolution: 'remove' });

      expect(events).toEqual(['inventory', 'compose', 'teardown']);
      expect(await recoveryFiles()).toHaveLength(1);
      inventory = [];
      expect((await scanStackDrift()).items).toEqual([]);
    });
  });

  describe('when deploys are on record', () => {
    const MISSING_SHA = 'a'.repeat(40);

    beforeEach(async () => {
      latestDeploys = [deployRecord(headSha, { status: 'failed' })];
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
    });

    function unmount(): void {
      renameSync(repoPath, `${repoPath}.away`);
    }

    function remount(): void {
      rmSync(repoPath, { recursive: true, force: true });
      renameSync(`${repoPath}.away`, repoPath);
    }

    async function createStackHere(): Promise<string> {
      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      return (await createStackInRepo('grafana', 'alpha', false)).commitSha;
    }

    const replacements: [string, () => Promise<unknown>][] = [
      ['the repo folder is gone', () => Promise.resolve()],
      ['an empty repo is in its place', () => initBareRepo(repoPath)],
      ['git access started a new repo', () => ensureRepoInitialized()],
      ['New Stack started a new repo', () => createStackHere()],
    ];

    test.each(replacements)('reports only the lost repo, asks no agent, and reports as before once it is back, when %s', async (_label, replace) => {
      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      unmount();
      await replace();

      expect(await scanStackDrift()).toEqual({
        items: [],
        summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
        scanErrors: [],
        hostAnomalies: [],
        repositoryError: LOST_REPOSITORY_MESSAGE,
      });
      expect(events).toEqual([]);

      remount();
      latestDeploys = [deployRecord(headSha)];
      const report = await scanStackDrift();
      expect(report.repositoryError).toBeUndefined();
      expect(report.items).toMatchObject([{ kind: 'content', host: 'alpha', stack: 'plex' }]);
    });

    test.each(replacements.flatMap(([label, replace]) => (['remove', 'trust_agent'] as const).map(
      (resolution) => [resolution, label, replace] as const,
    )))('refuses %s and changes nothing when %s', async (resolution, _label, replace) => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      unmount();
      await replace();
      const existedBefore = existsSync(repoPath);
      const headBefore = await getHeadOid(repoPath);

      const refusal: unknown = await resolveStackDriftItem({
        host: 'alpha', stack: 'plex', kind: 'untracked', resolution,
      }).catch((err: unknown) => err);
      expect(String(refusal)).toContain(LOST_REPOSITORY_MESSAGE);
      expect(events).toEqual(['inventory']);
      expect(existsSync(repoPath)).toBe(existedBefore);
      expect(await getHeadOid(repoPath)).toBe(headBefore);
    });

    test('reports as before when one recorded commit is present among several missing', async () => {
      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      latestDeploys = [
        deployRecord(MISSING_SHA, { stack: 'removed-long-ago' }),
        deployRecord(headSha),
        deployRecord('b'.repeat(40), { stack: 'also-removed' }),
      ];

      const report = await scanStackDrift();
      expect(report.repositoryError).toBeUndefined();
      expect(report.items).toMatchObject([{ kind: 'content', host: 'alpha', stack: 'plex' }]);
    });

    test('reports as before once a deploy from the new repo is on record', async () => {
      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      unmount();
      latestDeploys.push(deployRecord(await createStackHere(), { stack: 'grafana' }));

      const report = await scanStackDrift();
      expect(report.repositoryError).toBeUndefined();
      expect(report.items).toMatchObject([
        { kind: 'ghost', host: 'alpha', stack: 'grafana' },
        { kind: 'untracked', host: 'alpha', stack: 'plex' },
      ]);
    });

    test('recognises the old repo when every stack was last deployed from its replacement', async () => {
      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      latestDeploys = [deployRecord(MISSING_SHA)];
      supersededCommits = [headSha];

      expect((await scanStackDrift()).repositoryError).toBeUndefined();
    });

    test('fails the scan when a recorded commit is there but cannot be read', async () => {
      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      await commitFiles(repoPath, () => ({
        files: [{ path: 'notes.txt', content: 'x' }], message: 'next', author: { name: 'test', email: 'test@test.com' },
      }));
      const objectFile = join(repoPath, 'objects', headSha.slice(0, 2), headSha.slice(2));
      chmodSync(objectFile, 0o644);
      writeFileSync(objectFile, 'damaged');

      const outcome: unknown = await scanStackDrift().catch((err: unknown) => err);
      expect(outcome).toBeInstanceOf(Error);
      expect(String(outcome)).not.toContain(LOST_REPOSITORY_MESSAGE);
    });
  });

  describe('when the repo goes away after the rescan', () => {
    const replacements: [string, () => Promise<unknown>][] = [
      ['nothing', () => Promise.resolve()],
      ['a new repo with a first commit', () => ensureRepoInitialized()],
    ];

    test.each(replacements.flatMap(([label, replace]) => (['remove', 'trust_agent'] as const).map(
      (resolution) => [resolution, label, replace] as const,
    )))('refuses %s with %s in its place, also with no deploys on record', async (resolution, _label, replace) => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      inventory = [{ name: 'grafana', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
      let headBefore: string | null = null;
      composeResponse = async () => {
        renameSync(repoPath, `${repoPath}.away`);
        await replace();
        headBefore = await getHeadOid(repoPath);
        return { stack: 'grafana', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' };
      };

      const refusal: unknown = await resolveStackDriftItem({
        host: 'alpha', stack: 'grafana', kind: 'untracked', resolution,
      }).catch((err: unknown) => err);
      expect(String(refusal)).toContain(CHANGED_REPOSITORY_MESSAGE);
      expect(events).toEqual(['inventory', 'compose']);
      expect(await getHeadOid(repoPath)).toBe(headBefore);
    });

    test.each(['remove', 'trust_agent'] as const)('refuses %s when the storage comes back after a rescan that found no repo', async (resolution) => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      renameSync(repoPath, `${repoPath}.away`);
      inventory = [{ name: 'grafana', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
      composeResponse = () => {
        renameSync(`${repoPath}.away`, repoPath);
        return Promise.resolve({ stack: 'grafana', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' });
      };

      const refusal: unknown = await resolveStackDriftItem({
        host: 'alpha', stack: 'grafana', kind: 'untracked', resolution,
      }).catch((err: unknown) => err);
      expect(String(refusal)).toContain(CHANGED_REPOSITORY_MESSAGE);
      expect(events).toEqual(['inventory', 'compose']);
      expect(await getHeadOid(repoPath)).toBe(headSha);
    });
  });

  test('adopts into a repo whose last commit removed every file', async () => {
    const { scanStackDrift, resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    await commitFiles(repoPath, () => ({
      files: [], filesToDelete: [MANIFEST, 'plex'], message: 'clear', author: { name: 'test', email: 'test@test.com' },
    }));
    latestDeploys = [deployRecord(headSha)];
    inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];

    expect((await scanStackDrift()).items).toMatchObject([{ kind: 'untracked', host: 'alpha', stack: 'plex' }]);
    await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'untracked', resolution: 'trust_agent' });
    expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(AGENT_COMPOSE);
  });

  describe('ghost drift', () => {
    beforeEach(() => {
      latestDeploys = [deployRecord(headSha)];
      inventory = [];
    });

    test('trust_repo deploys the repo version and archives nothing', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_repo' });

      expect(events).toEqual(['inventory', 'deploy']);
      expect(result).toEqual({
        host: 'alpha',
        stack: 'plex',
        kind: 'ghost',
        resolution: 'trust_repo',
        recoveryCommitSha: null,
        commitSha: null,
        deployId: 42,
        deployStatus: 'succeeded',
      });
      const [request] = executeMock.mock.calls[0] as [DeployRequest];
      expect(request.action).toBe('deploy');
      expect(request).toMatchObject({ composeContent: REPO_COMPOSE, host: 'alpha' });
      expect(await recoveryFiles()).toEqual([]);
    });

    test('trust_agent drops the stack from the repo without touching the host', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' });

      expect(events).toEqual(['inventory']);
      expect(result.commitSha).toBeString();
      expect(result.deployId).toBeNull();
      expect(await readFileFromRepo(repoPath, MANIFEST)).not.toContain('plex');
      expect(await listFilesInRepo(repoPath)).not.toContain(composePath('plex'));
    });

    test('rejects the remove resolution', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'remove' }),
      ).rejects.toThrow(/does not apply to ghost drift/);
      expect(events).toEqual(['inventory']);
    });

    test('builds one agent client and decrypts the host key once', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_repo' });

      expect(agentConstructions).toBe(1);
      expect(privateKeyDecrypts).toBe(1);
      expect(events.filter((event) => event === 'inventory')).toHaveLength(1);
    });
  });

  describe('untracked drift', () => {
    beforeEach(async () => {
      inventory = [{ name: 'grafana', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
      composeResponse = () =>
        Promise.resolve({ stack: 'grafana', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' });
    });

    test('trust_agent adopts the host compose into the repo', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({
        host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'trust_agent',
      });

      expect(events).toEqual(['inventory', 'compose']);
      expect(result.commitSha).toBeString();
      expect(result.recoveryCommitSha).toBeNull();
      expect(await readFileFromRepo(repoPath, composePath('grafana'))).toBe(AGENT_COMPOSE);
      expect(await readFileFromRepo(repoPath, MANIFEST)).toContain('grafana');
      expect(await recoveryFiles()).toEqual([]);
    });

    test('remove archives the host compose before tearing the stack down', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({
        host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove',
      });

      expect(events).toEqual(['inventory', 'compose', 'teardown']);
      expect(result.recoveryCommitSha).toBeString();

      const archived = await recoveryFiles();
      expect(archived).toHaveLength(1);
      expect(archived[0]).toStartWith('.drift-recovery/alpha/grafana/');
      expect(await readFileFromRepo(repoPath, archived[0])).toBe(AGENT_COMPOSE);
    });

    test('trust_repo takes the same teardown path as remove', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'trust_repo' });

      expect(events).toEqual(['inventory', 'compose', 'teardown']);
      expect(await recoveryFiles()).toHaveLength(1);
    });

    test('a failed compose read aborts before teardown', async () => {
      composeResponse = () => Promise.reject(new Error('agent refused'));
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }),
      ).rejects.toThrow(/Could not archive the host copy of "alpha\/grafana"/);

      expect(events).toEqual(['inventory', 'compose']);
      expect(await recoveryFiles()).toEqual([]);
    });

    test('a failed archive commit aborts before teardown', async () => {
      const commitSpy = spyOn(repoModule, 'commitFiles').mockRejectedValue(new Error('object store is read-only'));
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      try {
        await expect(
          resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }),
        ).rejects.toThrow(/aborted and the host was left untouched/);
      } finally {
        commitSpy.mockRestore();
      }

      expect(events).toEqual(['inventory', 'compose']);
    });

    test('an empty host compose aborts before teardown and archives nothing', async () => {
      composeResponse = () =>
        Promise.resolve({ stack: 'grafana', composeContent: '  \n\t', composeHash: 'agent-hash' });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }),
      ).rejects.toThrow(/aborted and the host was left untouched\. The agent returned an empty compose file/);

      expect(events).toEqual(['inventory', 'compose']);
      expect(await recoveryFiles()).toEqual([]);
    });

    test('a failed teardown surfaces the agent logs and keeps the archive', async () => {
      teardownResponse = () => Promise.resolve({ success: false, logs: 'network in use' });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }),
      ).rejects.toThrow(/network in use/);

      expect(await recoveryFiles()).toHaveLength(1);
    });

    test('a failed teardown error carries the agent output bounded to 16 KiB with the omitted marker', async () => {
      const raw = `${Array.from({ length: 1000 }, (_, i) => `${String(i).padStart(5, '0')} ${'x'.repeat(94)}`).join('\n')}\nnetwork in use`;
      teardownResponse = () => Promise.resolve({ success: false, logs: raw });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      const failure = await resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }).catch((err: Error) => err);

      expect(failure).toBeInstanceOf(Error);
      const message = (failure as Error).message;
      const logs = message.slice(message.indexOf('00000 '));
      expect(logs).toMatch(/\[\.\.\. \d+ lines? \(\d+\.\d KiB\) omitted \.\.\.\]/);
      expect(Buffer.byteLength(logs)).toBeLessThanOrEqual(16 * 1024);
      expect(message).toEndWith('network in use');
    });

    test('a failed teardown with output of 16 KiB or less keeps it unchanged', async () => {
      const raw = `${'y'.repeat(99)}\n`.repeat(100);
      teardownResponse = () => Promise.resolve({ success: false, logs: raw });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      const failure = await resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }).catch((err: Error) => err);

      expect((failure as Error).message).toEndWith(` ${raw}`);
    });

    test('a failed teardown names the recovery commit and says the host may be partly torn down', async () => {
      teardownResponse = () => Promise.resolve({ success: false, logs: 'network in use' });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }),
      ).rejects.toThrow(
        /the host may be partly torn down, and re-running this resolution is safe\. The host copy is archived in [0-9a-f]{7}\./,
      );
    });
  });

  describe('content drift', () => {
    beforeEach(async () => {
      latestDeploys = [deployRecord(headSha)];
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
    });

    test('trust_repo archives the host version before redeploying the repo version', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({
        host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_repo',
      });

      expect(events).toEqual(['inventory', 'compose', 'deploy']);
      expect(result.recoveryCommitSha).toBeString();
      expect(result.deployId).toBe(42);

      const archived = await recoveryFiles();
      expect(archived).toHaveLength(1);
      expect(await readFileFromRepo(repoPath, archived[0])).toBe(AGENT_COMPOSE);

      const [request] = executeMock.mock.calls[0] as [DeployRequest];
      expect(request).toMatchObject({ composeContent: REPO_COMPOSE, forceRecreate: true });
    });

    test('a redeploy that never starts names the recovery commit and warns the compose may be gone', async () => {
      executeMock = mock(() => {
        events.push('deploy');
        return Promise.reject(new Error('pipeline unavailable'));
      });
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_repo' }),
      ).rejects.toThrow(
        /Could not start the redeploy of "alpha\/plex"; the host compose file may already be overwritten, and re-running this resolution is safe\. The host copy is archived in [0-9a-f]{7}\. pipeline unavailable/,
      );

      expect(events).toEqual(['inventory', 'compose', 'deploy']);
      expect(await recoveryFiles()).toHaveLength(1);
    });

    test('trust_agent adopts the host version over the repo version without an archive', async () => {
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      const result = await resolveStackDriftItem({
        host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_agent',
      });

      expect(events).toEqual(['inventory', 'compose']);
      expect(result.recoveryCommitSha).toBeNull();
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(AGENT_COMPOSE);
      expect(await readFileFromRepo(repoPath, composePath('plex'), headSha)).toBe(REPO_COMPOSE);
      expect(await recoveryFiles()).toEqual([]);
    });
  });

  describe('re-scan guard', () => {
    test('refuses when the stack is no longer drifted', async () => {
      latestDeploys = [deployRecord(headSha)];
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(REPO_COMPOSE) }];

      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_repo' }),
      ).rejects.toThrow(/no longer drifted/);
      expect(events).toEqual(['inventory']);
    });

    test('refuses when the drift kind changed since the scan', async () => {
      latestDeploys = [deployRecord(headSha)];
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];

      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' }),
      ).rejects.toThrow(/drift changed from ghost to content/);
      expect(await readFileFromRepo(repoPath, MANIFEST)).toContain('plex');
    });

    test('refuses when the deploy history no longer reports the stack in sync', async () => {
      latestDeploys = [deployRecord(headSha, { status: 'failed' })];
      inventory = [];

      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' }),
      ).rejects.toThrow(/no longer drifted/);
    });

    test('refuses when the agent could not read the target stack', async () => {
      latestDeploys = [deployRecord(headSha)];
      inventory = [];
      inventoryErrors = [{ name: 'plex', message: 'EACCES: permission denied' }];

      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' }),
      ).rejects.toThrow(/could not read "alpha\/plex": EACCES/);
      expect(events).toEqual(['inventory']);
      expect(await readFileFromRepo(repoPath, MANIFEST)).toContain('plex');
    });
  });

  test('surfaces an unreachable agent and changes nothing', async () => {
    inventory = [];
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    const failing = mock(() => Promise.reject(new Error('connect ECONNREFUSED')));
    mockModule<typeof import('@/lib/clients/agent-client')>('@/lib/clients/agent-client', (real) => ({ ...real, 
      AgentClient: class {
        getStackInventory = failing;
      },
    }));

    try {
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_repo' }),
      ).rejects.toThrow(/ECONNREFUSED/);
      expect(executeMock).not.toHaveBeenCalled();
      expect(await listFilesInRepo(repoPath)).toEqual([MANIFEST, composePath('plex')]);
    } finally {
      mockModule<typeof import('@/lib/clients/agent-client')>('@/lib/clients/agent-client', (real) => ({ ...real, 
        AgentClient: class {
          getStackInventory = () => { events.push('inventory'); return Promise.resolve({ stacks: inventory, errors: inventoryErrors }); };
          getStackCompose = () => { events.push('compose'); return composeResponse(); };
          teardown = () => { events.push('teardown'); return teardownResponse(); };
        },
      }));
    }
  });

  test('rejects a stack name that is not a safe path segment', async () => {
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    await expect(
      resolveStackDriftItem({ host: 'alpha', stack: '../etc', kind: 'ghost', resolution: 'trust_agent' }),
    ).rejects.toThrow(/Invalid stack name/);
    expect(events).toEqual([]);
  });

  test('rejects a host that is not managed', async () => {
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    await expect(
      resolveStackDriftItem({ host: 'beta', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' }),
    ).rejects.toThrow(/not found in managed_hosts/);
  });

  test('rejects a managed host that is not Docker-capable', async () => {
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
    await expect(
      resolveStackDriftItem({ host: 'gamma', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' }),
    ).rejects.toThrow(/not a Docker-capable managed host/);
  });
});
