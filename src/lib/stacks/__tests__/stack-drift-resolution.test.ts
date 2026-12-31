import { describe, test, expect, mock, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStackInventoryEntry, AgentStackInventoryError } from '@homelab-manager/agent/types';
import type { DeployRecord, DeployRequest } from '@/lib/deploy/types';
import type { DeployPipeline } from '@/lib/deploy/pipeline';
import * as gitConfig from '@/lib/config/git-config';
import * as pipelineFactory from '@/lib/deploy/pipeline-factory';
import * as repoModule from '@/lib/git/repo';
import { initBareRepo, commitFiles, getLog, listFilesInRepo, readFileFromRepo } from '@/lib/git/repo';
import { updateManifest } from '@/lib/git/editor-operations';
import { MANIFEST, composePath } from '@/lib/stacks/stack-repo-layout';
import { headEntries, seedForeignFiles } from '@/lib/test/foreign-files';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { STACKS_ACTION_REFUSED_MESSAGE, stacksNameUnsupportedMessage, stacksPathTakenMessage, type CommitAction } from '@/lib/errors/server-fn-error-copy';
import { mockStacksRepositoryRecord, resetRecordedRepository } from '@/lib/test/stacks-repository-record';
import { mockModule } from '@/lib/test/mock-module';
import { hostNotAnsweringMessage } from '@/lib/errors/agent-messages';
import * as agentHealth from '@/lib/services/agent-health-service';

const AGENT_COMPOSE = 'services:\n  plex:\n    image: plex:host-only\n';
const REPO_COMPOSE = 'services:\n  plex:\n    image: plex:repo\n';

/** Ordered log of every side effect the resolution reaches, so ordering assertions do not depend on mock call counts alone. */
let events: string[] = [];
let inventory: AgentStackInventoryEntry[] = [];
let inventoryErrors: AgentStackInventoryError[] = [];
let composeResponse: () => Promise<{ stack: string; composeContent: string; composeHash: string }>;
let teardownResponse: () => Promise<{ success: boolean; logs: string }>;
let latestDeploys: DeployRecord[] = [];
let agentConstructions = 0;
let privateKeyDecrypts = 0;


mockStacksRepositoryRecord();

mockModule<typeof import('@/lib/database/repositories/deploy-repository')>('@/lib/database/repositories/deploy-repository', (real) => ({ ...real, 
  DeployRepository: class {
    getLatestDeployPerStack = () => Promise.resolve(latestDeploys);
    hasActiveDeployForStack = () => Promise.resolve(false);
  },
}));

const MANAGED_HOSTS = [
  { name: 'alpha', agentUrl: 'http://alpha:3001', capabilities: { docker: true } },
  { name: 'delta', agentUrl: 'http://delta:3001', capabilities: { docker: true } },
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
  let hostAnswersSpy: Mock<typeof agentHealth.hostAnswers>;

  beforeEach(async () => {
    hostAnswersSpy = spyOn(agentHealth, 'hostAnswers').mockResolvedValue(true);
    events = [];
    inventory = [];
    inventoryErrors = [];
    latestDeploys = [];
    agentConstructions = 0;
    privateKeyDecrypts = 0;
    composeResponse = () =>
      Promise.resolve({ stack: 'plex', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' });
    teardownResponse = () => Promise.resolve({ success: true, logs: 'down' });

    resetRecordedRepository();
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
    hostAnswersSpy.mockRestore();
    loadGitConfigSpy.mockRestore();
    createDeployPipelineSpy.mockRestore();
    rmSync(testDir, { recursive: true, force: true });
  });

  async function recoveryFiles(): Promise<string[]> {
    return (await listFilesInRepo(repoPath)).filter((path) => path.startsWith('.drift-recovery/'));
  }

  test.each([
    ['ghost', 'trust_repo'],
    ['ghost', 'trust_agent'],
    ['untracked', 'trust_agent'],
    ['untracked', 'remove'],
    ['content', 'trust_repo'],
    ['content', 'trust_agent'],
  ] as const)('changes nothing for %s drift with %s when the host does not answer', async (kind, resolution) => {
    hostAnswersSpy.mockResolvedValue(false);
    const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

    const failure: unknown = await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind, resolution })
      .catch((err: unknown) => err);

    expect(failure).toEqual(new Error(hostNotAnsweringMessage('alpha')));
    expect(hostAnswersSpy.mock.calls.map(([url]) => url)).toEqual(['http://alpha:3001']);
    expect(events).toEqual([]);
    expect((await getLog(repoPath, 1))[0].oid).toBe(headSha);
  });

  describe('every way to commit', () => {
    const PLEX_COMPOSE = composePath('plex');
    const GRAFANA_COMPOSE = composePath('grafana');

    async function resolveGrafana(resolution: 'trust_agent' | 'remove'): Promise<void> {
      inventory = [{ name: 'grafana', hasComposeFile: true, composeHash: await hashOf(AGENT_COMPOSE) }];
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution });
    }

    async function dropPlex(): Promise<void> {
      const [head] = await getLog(repoPath, 1);
      latestDeploys = [deployRecord(head.oid)];
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'ghost', resolution: 'trust_agent' });
    }

    const WAYS: [string, CommitAction, () => Promise<unknown>, (path: string) => boolean][] = [
      ['new stack', 'save', async () => await (await import('@/lib/stacks/stack-service')).createStackInRepo('grafana', 'alpha', false), (path) => [MANIFEST, GRAFANA_COMPOSE].includes(path)],
      ['save', 'save', async () => await (await import('@/lib/stacks/stack-service')).saveStackComposeFile('plex', AGENT_COMPOSE), (path) => path === PLEX_COMPOSE],
      ['settings', 'settings', async () => await updateManifest({ stackName: 'plex', host: 'alpha', autoDeploy: true, author: { name: 'test', email: 'test@test.com' } }), (path) => path === MANIFEST],
      ['delete', 'delete', async () => await (await import('@/lib/stacks/stack-service')).deleteStackFromRepo('plex', false), (path) => path === MANIFEST || path.startsWith('plex/')],
      ['Adopt into repo', 'save', () => resolveGrafana('trust_agent'), (path) => [MANIFEST, GRAFANA_COMPOSE].includes(path)],
      ['archive before a drift is resolved', 'archive', () => resolveGrafana('remove'), (path) => path.startsWith('.drift-recovery/alpha/grafana/')],
      ['Drop from repo', 'delete', dropPlex, (path) => path === MANIFEST || path.startsWith('plex/')],
    ];

    test.each(WAYS)('leaves the files it does not change alone: %s', async (_name, _action, commit, isExpectedChange) => {
      seedForeignFiles(repoPath, ['', 'plex', 'plex/deep/er', 'other/deep', '.drift-recovery/alpha/old']);
      const before = headEntries(repoPath);

      await commit();

      const after = headEntries(repoPath);
      const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path));
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.filter((path) => !isExpectedChange(path))).toEqual([]);
    });

    test.each(WAYS)('says what could not be done when the commit is refused: %s', async (_name, action, commit) => {
      seedForeignFiles(repoPath, [], { 'caf\xe9.txt': '100644' });
      const before = headEntries(repoPath);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      const refusal = await commit().catch((err: unknown) => err);
      errorSpy.mockRestore();

      expect((refusal as Error).message).toEndWith(stacksNameUnsupportedMessage('caf\uFFFD.txt', action));
      expect(headEntries(repoPath)).toEqual(before);
    });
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
        deployLogs: 'deployed plex',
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

    test.each([
      ['another compose file', AGENT_COMPOSE],
      ['the same compose file', REPO_COMPOSE],
    ])('trust_agent refuses a name the repo has on another host, when this host runs %s', async (_what, composeContent) => {
      inventory = [{ name: 'plex', hasComposeFile: true, composeHash: await hashOf(composeContent) }];
      composeResponse = () => Promise.resolve({ stack: 'plex', composeContent, composeHash: 'agent-hash' });
      const manifestBefore = await readFileFromRepo(repoPath, MANIFEST);
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      const failure = await resolveStackDriftItem({ host: 'delta', stack: 'plex', kind: 'untracked', resolution: 'trust_agent' }).catch((err: unknown) => err);

      expect(failure).toEqual(
        new Error('The repository already has a stack named plex, on alpha. Adopting this one would replace its file. Nothing was changed.'),
      );

      expect(events).toEqual(['inventory', 'compose']);
      expect((await getLog(repoPath, 1))[0].oid).toBe(headSha);
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(REPO_COMPOSE);
      expect(await readFileFromRepo(repoPath, MANIFEST)).toBe(manifestBefore);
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

    test('says that the copy cannot be saved when something else has the name of the archive folder', async () => {
      await commitFiles(repoPath, () => ({ files: [{ path: '.drift-recovery', content: 'x' }], message: 'in the way', author: { name: 'test', email: 'test@test.com' } }));
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      const refusal = await resolveStackDriftItem({ host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove' }).catch((err: unknown) => err);
      errorSpy.mockRestore();

      expect((refusal as Error).message).toEndWith(` ${stacksPathTakenMessage('.drift-recovery', 'archive')}`);
      expect(events).toEqual(['inventory', 'compose']);
    });

    test('storage that drops out after the scan aborts before teardown', async () => {
      composeResponse = () => {
        renameSync(repoPath, `${repoPath}.away`);
        return Promise.resolve({ stack: 'grafana', composeContent: AGENT_COMPOSE, composeHash: 'agent-hash' });
      };
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');

      const refusal = await resolveStackDriftItem({
        host: 'alpha', stack: 'grafana', kind: 'untracked', resolution: 'remove',
      }).catch((err: unknown) => err);
      expect(refusal).toMatchObject({ code: 'stacks_repository_missing', message: STACKS_ACTION_REFUSED_MESSAGE });
      errorSpy.mockRestore();

      expect(events).toEqual(['inventory', 'compose']);
      expect(existsSync(repoPath)).toBe(false);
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
      expect(result).toMatchObject({ deployId: 42, deployLogs: 'deployed plex' });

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
