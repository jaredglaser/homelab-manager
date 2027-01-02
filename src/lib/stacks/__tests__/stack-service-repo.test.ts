import { describe, test, expect, mock, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import git from 'isomorphic-git';
import type { AgentStackInventoryEntry, AgentStackInventoryError } from '@homelab-manager/agent/types';
import type { DeployRecord, DeployRequest } from '@/lib/deploy/types';
import type { DeployPipeline } from '@/lib/deploy/pipeline';
import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import type { StackManifest } from '@/lib/git/manifest';
import * as agentHealth from '@/lib/services/agent-health-service';
import * as gitConfig from '@/lib/config/git-config';
import * as pipelineFactory from '@/lib/deploy/pipeline-factory';
import * as repoModule from '@/lib/git/repo';
import { initBareRepo, commitFiles, readFileFromRepo, withRepoLock, FileNotFoundError } from '@/lib/git/repo';
import { DRIFT_HOST_SETUP_UNFINISHED_MESSAGE, MISSING_REPO_COMPOSE_MESSAGE } from '@/lib/stacks/stack-drift-service';
import { parseManifest } from '@/lib/git/manifest';
import { MANIFEST, composePath, serializeManifest } from '@/lib/stacks/stack-repo-layout';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { STACKS_ACTION_REFUSED_MESSAGE, stacksPathTakenMessage } from '@/lib/errors/server-fn-error-copy';
import { openStacksRepository } from '@/lib/git/stacks-repository';
import { mockStacksRepositoryRecord, resetRecordedRepository } from '@/lib/test/stacks-repository-record';
import { mockModule } from '@/lib/test/mock-module';
import { mockSetTimeout } from '@/lib/test/mock-timers';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { hostFailureMessage } from '@/lib/errors/host-failure-copy';
import { AgentTlsPinMissingError } from '@/lib/clients/agent-http';

const PLEX_COMPOSE = 'services:\n  plex:\n    image: plex:repo\n';

let latestDeploys: DeployRecord[] = [];
let deployHistory: DeployRecord[] = [];
let latestDeploysError: Error | null = null;
let hasActiveDeploy = false;
let managedHosts: ManagedHost[] = [];
let inventoryByHost = new Map<string, AgentStackInventoryEntry[]>();
let inventoryErrorsByHost = new Map<string, AgentStackInventoryError[]>();
let unreachableHosts = new Set<string>();
const fetchFailures = new Map<string, () => Promise<Response>>();
let silentHosts = new Map<string, () => Promise<never>>();
let silentKeyLookups = new Set<string>();
let hostList: () => Promise<ManagedHost[]> = () => Promise.resolve(managedHosts);
let onWait: (host: string) => void = () => {};
let onInventoryRead: (host: string) => void = () => {};
let inventoryCalls: { host: string; signal: AbortSignal | undefined }[] = [];

const never = () => new Promise<never>(() => {});

mockStacksRepositoryRecord();

mockModule<typeof import('@/lib/database/repositories/deploy-repository')>('@/lib/database/repositories/deploy-repository', (real) => ({ ...real, 
  DeployRepository: class {
    getLatestDeployPerStack = () =>
      latestDeploysError ? Promise.reject(latestDeploysError) : Promise.resolve(latestDeploys);
    getDeployHistory = (stack: string, host: string, limit: number) =>
      Promise.resolve(
        deployHistory.filter((d) => d.stack === stack && d.host === host).slice(0, limit),
      );
    hasActiveDeployForStack = () => Promise.resolve(hasActiveDeploy);
  },
}));

mockModule<typeof import('@/lib/database/repositories/host-repository')>('@/lib/database/repositories/host-repository', (real) => ({ ...real, 
  HostRepository: class {
    findAll = () => hostList();
    findByName = (name: string) => Promise.resolve(managedHosts.find((h) => h.name === name) ?? null);
  },
}));

mockModule<typeof import('@/lib/clients/agent-client')>('@/lib/clients/agent-client', (real) => {
  // Once the mock is installed, `real.AgentClient` is the mock itself, so the original is kept here.
  const RealAgentClient = real.AgentClient;
  return { ...real,
  AgentClient: class {
    getStackInventory: (signal?: AbortSignal) => Promise<{
      stacks: AgentStackInventoryEntry[];
      errors: AgentStackInventoryError[];
    }>;

    constructor(opts: ConstructorParameters<typeof RealAgentClient>[0]) {
      const host = managedHosts.find((h) => h.agentUrl === opts.agentUrl)?.name ?? '';
      const fetchFailure = fetchFailures.get(host);
      if (fetchFailure) {
        const client = new RealAgentClient({ ...opts, fetchFn: mock(fetchFailure) as unknown as typeof fetch });
        this.getStackInventory = (signal) => client.getStackInventory(signal);
        return;
      }
      this.getStackInventory = (signal) => {
        inventoryCalls.push({ host, signal });
        const silent = silentHosts.get(host);
        if (silent) {
          onWait(host);
          return silent();
        }
        if (unreachableHosts.has(host)) return Promise.reject(new Error(`agent ${host} unreachable`));
        return Promise.resolve({
          stacks: inventoryByHost.get(host) ?? [],
          get errors() {
            onInventoryRead(host);
            return inventoryErrorsByHost.get(host) ?? [];
          },
        });
      };
    }
  },
};
});

mockModule<typeof import('@/lib/database/repositories/agent-keypairs-repository')>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({ ...real, 
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = (name: string) => {
      if (!silentKeyLookups.has(name)) return Promise.resolve({ kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' });
      onWait(name);
      return never();
    };
  },
}));

mockModule<typeof import('@/lib/crypto/agent-jwt')>('@/lib/crypto/agent-jwt', (real) => ({ ...real,  signAgentJwt: () => Promise.resolve('jwt') }));
mockModule<typeof import('@/lib/crypto/master-key')>('@/lib/crypto/master-key', (real) => ({ ...real,  loadMasterKeyring: () => Promise.resolve({}) }));

function host(name: string, dockerEnabled: boolean): ManagedHost {
  return {
    id: 1,
    name,
    agentUrl: `http://${name}:3001`,
    capabilities: { docker: dockerEnabled },
    agentVersion: null,
    agentImage: null,
    agentImageTag: null,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    status: 'healthy',
    createdAt: new Date('2026-05-01T00:00:00Z'),
    updatedAt: new Date('2026-05-01T00:00:00Z'),
    lastSweptAt: null,
    agentUpdate: null,
    tlsEnrollment: null,
  };
}

function deployRecord(overrides?: Partial<DeployRecord>): DeployRecord {
  return {
    id: 1,
    stack: 'plex',
    host: 'alpha',
    commitSha: 'deadbeef',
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

async function hashOf(content: string): Promise<string> {
  const { computeHash } = await import('@/lib/deploy/change-detection');
  return computeHash(content);
}

describe('stack-service repo-backed operations', () => {
  let testDir: string;
  let repoPath: string;
  let loadGitConfigSpy: ReturnType<typeof spyOn>;

  /** Commit a manifest (and optional extra files) onto the bare repo, returning the new HEAD sha. */
  async function seed(
    stacks: StackManifest['stacks'],
    files: { path: string; content: string }[] = [],
  ): Promise<string> {
    await initBareRepo(repoPath);
    return commitFiles(repoPath, () => ({
      files: [{ path: MANIFEST, content: serializeManifest({ stacks }) }, ...files],
      message: 'seed',
      author: { name: 'test', email: 'test@test.com' },
    }));
  }

  let hostAnswersSpy: Mock<typeof agentHealth.hostAnswers>;

  beforeEach(async () => {
    hostAnswersSpy = spyOn(agentHealth, 'hostAnswers').mockResolvedValue(true);
    latestDeploys = [];
    deployHistory = [];
    latestDeploysError = null;
    hasActiveDeploy = false;
    managedHosts = [host('alpha', true)];
    inventoryByHost = new Map();
    inventoryErrorsByHost = new Map();
    unreachableHosts = new Set();
    fetchFailures.clear();
    silentHosts = new Map();
    silentKeyLookups = new Set();
    hostList = () => Promise.resolve(managedHosts);
    onWait = () => {};
    onInventoryRead = () => {};
    inventoryCalls = [];

    resetRecordedRepository();
    testDir = mkdtempSync(join(getTestTmpDir(), 'stack-service-repo-'));
    repoPath = join(testDir, 'test.git');

    loadGitConfigSpy = spyOn(gitConfig, 'loadGitConfig').mockReturnValue({
      reposDir: testDir,
      repoName: 'test',
      repoPath,
    });
  });

  afterEach(() => {
    hostAnswersSpy.mockRestore();
    loadGitConfigSpy.mockRestore();
    rmSync(testDir, { recursive: true, force: true });
  });

  describe('getStackSummaries', () => {
    test('returns [] when the manifest does not exist', async () => {
      const { getStackSummaries } = await import('@/lib/stacks/stack-service');
      expect(await getStackSummaries()).toEqual([]);
    });

    test('marks a stack in_sync when its latest deploy is at HEAD', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploys = [deployRecord({ commitSha: headSha })];

      const { getStackSummaries } = await import('@/lib/stacks/stack-service');
      const summaries = await getStackSummaries();

      expect(summaries).toHaveLength(1);
      expect(summaries[0].name).toBe('plex');
      expect(summaries[0].host).toBe('alpha');
      expect(summaries[0].deployMode).toBe('auto');
      expect(summaries[0].syncStatus).toBe('in_sync');
    });

    test('marks a stack pending when its latest deploy is behind HEAD', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: false } });
      latestDeploys = [deployRecord({ commitSha: 'an-older-sha' })];

      const { getStackSummaries } = await import('@/lib/stacks/stack-service');
      const [summary] = await getStackSummaries();
      expect(summary.syncStatus).toBe('pending');
      expect(summary.deployMode).toBe('manual');
    });

    test('falls back to unknown sync status when the deploy lookup fails', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploysError = new Error('connection refused');
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      const { getStackSummaries } = await import('@/lib/stacks/stack-service');
      const [summary] = await getStackSummaries();

      expect(summary.syncStatus).toBe('unknown');
      expect(errorSpy).toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    test('rethrows a programming error rather than reporting every stack as unknown', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploysError = new TypeError('undefined is not a function');

      const { getStackSummaries } = await import('@/lib/stacks/stack-service');
      await expect(getStackSummaries()).rejects.toThrow(TypeError);
    });
  });

  describe('getStackDetailByName', () => {
    test('returns the detail with compose content and parsed variable names', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: 'image: ${PLEX_IMAGE}' },
      ]);

      const { getStackDetailByName } = await import('@/lib/stacks/stack-service');
      const detail = await getStackDetailByName('plex');

      expect(detail?.name).toBe('plex');
      expect(detail?.host).toBe('alpha');
      expect(detail?.composeContent).toBe('image: ${PLEX_IMAGE}');
      expect(detail?.variableNames).toEqual(['PLEX_IMAGE']);
    });

    test('returns empty compose content when the stack has no compose file yet', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });

      const { getStackDetailByName } = await import('@/lib/stacks/stack-service');
      const detail = await getStackDetailByName('plex');

      expect(detail?.composeContent).toBe('');
      expect(detail?.variableNames).toEqual([]);
    });

    test('returns null for a stack that is not in the manifest', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });

      const { getStackDetailByName } = await import('@/lib/stacks/stack-service');
      expect(await getStackDetailByName('sonarr')).toBeNull();
    });

    test('returns null when reading the compose file fails for a reason other than absence', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const readSpy = spyOn(repoModule, 'readFileFromRepo').mockImplementation(
        async (_repo: string, path: string) => {
          if (path === MANIFEST) {
            return serializeManifest({ stacks: { plex: { host: 'alpha', autoDeploy: true } } });
          }
          throw new Error('object store is corrupt');
        },
      );

      const { getStackDetailByName } = await import('@/lib/stacks/stack-service');
      expect(await getStackDetailByName('plex')).toBeNull();

      readSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });

  describe('getStackDeployHistory', () => {
    test('returns the stack history as serializable records', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      deployHistory = [deployRecord({ id: 7, logs: 'deploy ok' })];

      const { getStackDeployHistory } = await import('@/lib/stacks/stack-service');
      const records = await getStackDeployHistory('plex', 10);

      expect(records).toHaveLength(1);
      expect(records[0].id).toBe(7);
      expect(records[0].createdAt).toBe('2026-05-01T00:00:00.000Z');
    });

    test('returns [] for a stack that is not in the manifest', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      deployHistory = [deployRecord()];

      const { getStackDeployHistory } = await import('@/lib/stacks/stack-service');
      expect(await getStackDeployHistory('sonarr', 10)).toEqual([]);
    });
  });

  describe('saveStackComposeFile', () => {
    test('commits the new compose content and returns the commit sha', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: 'old' },
      ]);

      const { saveStackComposeFile } = await import('@/lib/stacks/stack-service');
      const { commitSha } = await saveStackComposeFile('plex', PLEX_COMPOSE);

      expect(commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(PLEX_COMPOSE);
    });
  });

  describe('createStackInRepo', () => {
    test('adds the stack to the manifest with an empty compose file', async () => {
      await seed({});

      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      const { commitSha } = await createStackInRepo('plex', 'alpha', true);

      expect(commitSha).toMatch(/^[0-9a-f]{40}$/);
      const manifest = parseManifest(await readFileFromRepo(repoPath, MANIFEST));
      expect(manifest.stacks.plex).toEqual({ host: 'alpha', autoDeploy: true });
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe('');
    });

    test('creates the manifest when the repo has none yet', async () => {
      await initBareRepo(repoPath);
      await commitFiles(repoPath, () => ({
        files: [{ path: 'README.md', content: 'pushed first' }],
        message: 'readme',
        author: { name: 'test', email: 'test@test.com' },
      }));

      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      await createStackInRepo('plex', 'alpha', false);

      const manifest = parseManifest(await readFileFromRepo(repoPath, MANIFEST));
      expect(manifest.stacks.plex).toEqual({ host: 'alpha', autoDeploy: false });
    });

    test('rejects a stack name that would escape the stack directory', async () => {
      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      await expect(createStackInRepo('../etc', 'alpha', false)).rejects.toThrow(/Invalid stack name/);
    });

    test('rejects a host that is not in managed_hosts', async () => {
      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      await expect(createStackInRepo('plex', 'nowhere', false)).rejects.toThrow(
        /not found in managed_hosts/,
      );
    });

    test('rejects a stack name already in the manifest', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });

      const { createStackInRepo } = await import('@/lib/stacks/stack-service');
      const attempt = createStackInRepo('plex', 'alpha', false);
      await expect(attempt).rejects.toBeInstanceOf(TaggedServerError);
      await expect(attempt).rejects.toMatchObject({ code: 'name_taken', field: 'stackName' });
    });
  });

  describe('deleteStackFromRepo', () => {
    test('unmanage path removes the stack from the manifest and deletes its files', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);

      const { deleteStackFromRepo } = await import('@/lib/stacks/stack-service');
      const result = await deleteStackFromRepo('plex', false);

      expect(result.status).toBe('removed');
      const manifest = parseManifest(await readFileFromRepo(repoPath, MANIFEST));
      expect(manifest.stacks.plex).toBeUndefined();
      await expect(readFileFromRepo(repoPath, composePath('plex'))).rejects.toBeInstanceOf(
        FileNotFoundError,
      );
    });

    test('teardown path dispatches a teardown deploy and leaves the manifest alone', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);
      const execute = mock(() => Promise.resolve({ deployId: 99, status: 'in_progress' as const, logs: '' }));
      const pipelineSpy = spyOn(pipelineFactory, 'createDeployPipeline').mockResolvedValue({
        pipeline: { execute } as unknown as DeployPipeline,
        deployRepo: {} as never,
        stackRepoWriter: {} as never,
      });

      const { deleteStackFromRepo } = await import('@/lib/stacks/stack-service');
      const result = await deleteStackFromRepo('plex', true);

      expect(result).toEqual({ status: 'teardown-pending', deployId: 99 });
      expect(execute).toHaveBeenCalledTimes(1);
      const manifest = parseManifest(await readFileFromRepo(repoPath, MANIFEST));
      expect(manifest.stacks.plex).toBeDefined();

      pipelineSpy.mockRestore();
    });

    test('throws for a stack that is not in the manifest', async () => {
      await seed({});

      const { deleteStackFromRepo } = await import('@/lib/stacks/stack-service');
      await expect(deleteStackFromRepo('plex', false)).rejects.toThrow(/not found in manifest/);
    });

    test('throws while a deploy for the stack is still running', async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } });
      hasActiveDeploy = true;

      const { deleteStackFromRepo } = await import('@/lib/stacks/stack-service');
      await expect(deleteStackFromRepo('plex', false)).rejects.toThrow(/active deploy in progress/);
    });
  });

  describe('rollback', () => {
    let deployed: DeployRequest[];
    let waitingPush: DeployRequest | null;
    const dropQueuedDeploy = mock<DeployRepository['dropQueuedDeploy']>(() => Promise.resolve());
    const getQueuedDeploy = mock<DeployRepository['getQueuedDeploy']>(() => Promise.resolve(waitingPush && { request: waitingPush, deployId: 98 }));
    const execute = mock<DeployPipeline['execute']>(async (request, commit) => {
      deployed.push({ ...request, commitSha: await commit!() });
      return { deployId: 99, status: 'in_progress', logs: '' };
    });
    const OLD = 'services:\n  plex:\n    image: plex:1\n';
    let pipelineSpy: Mock<typeof pipelineFactory.createDeployPipeline>;
    let oldSha: string;
    let newestSha: string;

    beforeEach(async () => {
      deployed = [];
      waitingPush = null;
      dropQueuedDeploy.mockClear();
      pipelineSpy = spyOn(pipelineFactory, 'createDeployPipeline').mockResolvedValue({
        pipeline: { execute } as unknown as DeployPipeline,
        deployRepo: { getQueuedDeploy, dropQueuedDeploy } as unknown as DeployRepository,
        stackRepoWriter: {} as never,
      });
      oldSha = await seed({ plex: { host: 'alpha', autoDeploy: true }, sonarr: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: OLD },
        { path: 'plex/notes.txt', content: 'first notes' },
        { path: composePath('sonarr'), content: 'image: sonarr:1' },
      ]);
      await commit([{ path: composePath('plex'), content: 'image: plex:2' }]);
      newestSha = await commit([
        { path: composePath('plex'), content: 'image: plex:3' },
        { path: 'plex/notes.txt', content: 'newer notes' },
        { path: composePath('sonarr'), content: 'image: sonarr:2' },
      ]);
    });

    afterEach(() => {
      pipelineSpy.mockRestore();
    });

    const commit = (files: repoModule.FileEntry[], filesToDelete?: string[]) =>
      commitFiles(repoPath, () => ({ files, filesToDelete, message: 'change', author: { name: 'test', email: 'test@test.com' } }));

    const failure = (attempt: Promise<unknown>) => attempt.then(() => null, (err: unknown) => err);

    async function rollBack(commitSha: string) {
      const { triggerStackDeploy } = await import('@/lib/stacks/stack-service');
      return await triggerStackDeploy({ stack: 'plex', host: 'alpha', action: 'deploy', commitSha });
    }

    const headSha = async () => (await repoModule.getLog(repoPath, 1))[0].oid;

    test('over several versions adds one commit that changes only the compose file of the stack', async () => {
      await rollBack(oldSha);

      const log = await repoModule.getLog(repoPath);
      expect(log).toHaveLength(4);
      expect(log[1].oid).toBe(newestSha);
      expect(log[0].message).toBe(`Roll back plex to ${oldSha.slice(0, 7)}`);
      expect(await repoModule.diffCommits(repoPath, newestSha, log[0].oid)).toEqual([composePath('plex')]);
      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe(OLD);
    });

    test('deploys the old compose file once, with the new commit', async () => {
      const result = await rollBack(oldSha);

      expect(result.deployId).toBe(99);
      expect(deployed).toEqual([{
        stack: 'plex',
        host: 'alpha',
        composeContent: OLD,
        commitSha: await headSha(),
        envContent: '',
        action: 'deploy',
        trigger: 'manual_rollback',
        autoApproved: true,
        forceRecreate: true,
      }]);
    });

    test('can go forward again to a version in between and to the newest one', async () => {
      await rollBack(oldSha);
      await rollBack(newestSha);

      expect(await readFileFromRepo(repoPath, composePath('plex'))).toBe('image: plex:3');
      expect(deployed.at(-1)).toMatchObject({ composeContent: 'image: plex:3', commitSha: await headSha() });
    });

    test('to the version the repository already has adds no commit, and still recreates the containers', async () => {
      const latest = await commit([{ path: composePath('plex'), content: OLD }]);

      await rollBack(oldSha);

      expect(await headSha()).toBe(latest);
      expect(deployed.at(-1)).toMatchObject({ commitSha: latest, composeContent: OLD, forceRecreate: true });
    });

    describe('while a git push lands', () => {
      const push = (): DeployRequest => ({
        stack: 'plex', host: 'alpha', composeContent: 'image: plex:4', commitSha: 'pushed', envContent: '', action: 'deploy', trigger: 'git_push', autoApproved: true,
      });

      test('drops a push that landed before the commit, because the rollback replaces it', async () => {
        const rollingBack = withRepoLock(repoPath, async () => {
          const rollback = rollBack(oldSha);
          await commit([{ path: composePath('plex'), content: 'image: plex:4' }]);
          waitingPush = push();
          return { rollback };
        });
        await (await rollingBack).rollback;

        expect((await repoModule.getLog(repoPath, 2)).map(({ message }) => message)).toEqual([`Roll back plex to ${oldSha.slice(0, 7)}`, 'change']);
        expect(dropQueuedDeploy.mock.calls).toEqual([[push()]]);
      });

      test('keeps a push that landed after the commit', async () => {
        const writeRef = git.writeRef.bind(git);
        const writeSpy = spyOn(git, 'writeRef').mockImplementation(async (args) => {
          await writeRef(args);
          waitingPush = push();
        });
        await rollBack(oldSha);
        expect(writeSpy).toHaveBeenCalled();
        writeSpy.mockRestore();
        expect(dropQueuedDeploy).not.toHaveBeenCalled();
      });

      test('keeps the push when the commit cannot be written', async () => {
        const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
        const writeSpy = spyOn(git, 'writeCommit').mockRejectedValue(new Error('ENOSPC: no space left on device'));
        waitingPush = push();
        await failure(rollBack(oldSha));
        writeSpy.mockRestore();
        errorSpy.mockRestore();
        expect(dropQueuedDeploy).not.toHaveBeenCalled();
      });
    });

    test('makes no commit when the pipeline refuses the deploy', async () => {
      execute.mockResolvedValueOnce({ status: 'failed', logs: 'Stack "plex" has a deploy (#7) awaiting approval.' });

      expect(await failure(rollBack(oldSha))).toMatchObject({
        message: 'Deploy of alpha/plex could not be started: Stack "plex" has a deploy (#7) awaiting approval.',
      });

      expect(await headSha()).toBe(newestSha);
    });

    test('deploys nothing and says why when the commit cannot be written', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const writeSpy = spyOn(git, 'writeCommit').mockRejectedValue(new Error('ENOSPC: no space left on device'));

      const refusal = await failure(rollBack(oldSha));
      writeSpy.mockRestore();
      errorSpy.mockRestore();

      expect(refusal).toEqual(new Error(
        'The change could not be saved in the stacks repository, so nothing was deployed. Check the server logs, then try again.',
      ));
      expect(await headSha()).toBe(newestSha);
      expect(deployed).toEqual([]);
    });

    test('names the file that is in the way of the compose file, and deploys nothing', async () => {
      const blocked = await commit([{ path: 'plex', content: 'a file' }], ['plex/']);

      expect(await failure(rollBack(oldSha))).toMatchObject({
        code: 'stacks_path_refused',
        message: stacksPathTakenMessage('plex', 'rollback'),
      });

      expect(await headSha()).toBe(blocked);
      expect(deployed).toEqual([]);
    });
  });

  describe('while the stacks repository is not in its folder', () => {
    const execute = mock(() => Promise.resolve({ deployId: 99, status: 'succeeded' as const, logs: '' }));
    let pipelineSpy: Mock<typeof pipelineFactory.createDeployPipeline>;
    let errorSpy: Mock<typeof console.error>;

    beforeEach(async () => {
      await seed({ plex: { host: 'alpha', autoDeploy: true } }, [{ path: composePath('plex'), content: PLEX_COMPOSE }]);
      await openStacksRepository();
      renameSync(repoPath, `${repoPath}.away`);
      inventoryCalls = [];
      execute.mockClear();
      errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      pipelineSpy = spyOn(pipelineFactory, 'createDeployPipeline').mockResolvedValue({
        pipeline: { execute } as unknown as DeployPipeline,
        deployRepo: {} as never,
        stackRepoWriter: {} as never,
      });
    });

    afterEach(() => {
      pipelineSpy.mockRestore();
      errorSpy.mockRestore();
    });

    type Service = typeof import('@/lib/stacks/stack-service');
    test.each<[string, (service: Service) => Promise<unknown>]>([
      ['the stack list', (service) => service.getStackSummaries()],
      ['a stack page', (service) => service.getStackDetailByName('plex')],
      ['the drift scan', (service) => service.scanStackDrift()],
      ['deploy', (service) => service.triggerStackDeploy({ stack: 'plex', host: 'alpha', action: 'deploy' })],
      ['update', (service) => service.triggerStackDeploy({ stack: 'plex', host: 'alpha', action: 'update' })],
      ['teardown', (service) => service.triggerStackDeploy({ stack: 'plex', host: 'alpha', action: 'teardown' })],
      ['rollback', (service) => service.triggerStackDeploy({ stack: 'plex', host: 'alpha', action: 'deploy', commitSha: 'a'.repeat(40) })],
      ['save', (service) => service.saveStackComposeFile('plex', 'changed')],
      ['new stack', (service) => service.createStackInRepo('sonarr', 'alpha', true)],
      ['delete', (service) => service.deleteStackFromRepo('plex', false)],
      ['delete with teardown', (service) => service.deleteStackFromRepo('plex', true)],
      ['a drift action', (service) => service.resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_repo' })],
    ])('refuses %s, asks no host and starts no deploy', async (_label, act) => {
      const refusal = await act(await import('@/lib/stacks/stack-service')).catch((err: unknown) => err);
      expect(refusal).toMatchObject({ code: 'stacks_repository_missing', message: STACKS_ACTION_REFUSED_MESSAGE });

      expect(execute).not.toHaveBeenCalled();
      expect(inventoryCalls).toEqual([]);
      expect(existsSync(repoPath)).toBe(false);
    });
  });

  describe('getManagedHostNames', () => {
    test('returns the name of every managed host', async () => {
      managedHosts = [host('alpha', true), host('beta', false)];

      const { getManagedHostNames } = await import('@/lib/stacks/stack-service');
      expect(await getManagedHostNames()).toEqual(['alpha', 'beta']);
    });

    test('tells the browser when the database is away', async () => {
      hostList = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

      const { getManagedHostNames } = await import('@/lib/stacks/stack-service');
      expect(await getManagedHostNames().catch((err: unknown) => err)).toMatchObject({ code: 'database_away' });
    });
  });

  describe('scanStackDrift', () => {
    test('reports a stack the host has but the repo does not as untracked', async () => {
      await seed({});
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.summary).toEqual({ total: 1, ghost: 0, untracked: 1, content: 0 });
      expect(report.items[0]).toMatchObject({ kind: 'untracked', host: 'alpha', stack: 'plex' });
      expect(report.scanErrors).toEqual([]);
    });

    test('reports a differing compose hash as content drift', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf('services: {}\n') },
      ]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.summary.content).toBe(1);
      expect(report.items[0]).toMatchObject({ kind: 'content', host: 'alpha', stack: 'plex' });
    });

    test('reports no drift when the host matches the repo', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.items).toEqual([]);
      expect(report.summary.total).toBe(0);
    });

    test('records a scan error for a repo host that is not Docker-capable', async () => {
      managedHosts = [host('alpha', true), host('beta', false)];
      await seed({
        plex: { host: 'alpha', autoDeploy: true },
        sonarr: { host: 'beta', autoDeploy: true },
      }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
        { path: composePath('sonarr'), content: 'services: {}\n' },
      ]);
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.scanErrors).toEqual([
        { host: 'beta', message: 'Host is not managed or is not Docker-capable; drift scan skipped.' },
      ]);
    });

    test('records a scan error for an unreachable host and still scans the others', async () => {
      managedHosts = [host('alpha', true), host('beta', true)];
      await seed({});
      unreachableHosts.add('beta');
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.scanErrors).toEqual([{ host: 'beta', message: 'agent beta unreachable' }]);
      expect(report.items).toHaveLength(1);
      errorSpy.mockRestore();
    });

    async function scanWithFetch(fetchFailure: () => Promise<Response>, loggedMessage: string) {
      managedHosts = [host('alpha', true)];
      await seed({});
      fetchFailures.set('alpha', fetchFailure);
      using errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const timers = mockSetTimeout({ fireImmediately: true });

      try {
        const { scanStackDrift } = await import('@/lib/stacks/stack-service');
        const { scanErrors } = await scanStackDrift();
        const logged = errorSpy.mock.calls.map(([line, cause]: unknown[]) => [line, cause instanceof Error ? cause.message : cause]);
        expect(logged).toContainEqual(['[StackService] drift scan failed for host "alpha":', loggedMessage]);
        return scanErrors;
      } finally {
        timers.restore();
      }
    }

    const scanWithFetchFailing = (cause: Error) => scanWithFetch(() => Promise.reject(cause), `Agent request failed: ${cause.message}`);

    test.each([
      ['its body read gives up first', 3000],
      ['the scan runs out of time first', 8000],
    ])('says what happened when something that is not the agent holds its body open and %s', async (_name, expiresFirst) => {
      const { DRIFT_SCAN_NO_ANSWER_MESSAGE } = await import('@/lib/stacks/stack-service');
      const message = expiresFirst === 8000 ? DRIFT_SCAN_NO_ANSWER_MESSAGE : hostFailureMessage('agent_not_answering', 'HTTP 401');
      const timedOut = new DOMException('The operation timed out.', 'TimeoutError');
      const timers = new Map<number, AbortController>();
      using timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const timer = new AbortController();
        timers.set(ms, timer);
        if (ms === 3000) queueMicrotask(() => timers.get(expiresFirst)?.abort(timedOut));
        return timer.signal;
      });

      const errors = await scanWithFetch(
        () => Promise.resolve(new Response(new ReadableStream(), { status: 401 })),
        expiresFirst === 8000 ? 'no answer within 8 seconds' : message,
      );

      expect(timeoutSpy).toHaveBeenCalledWith(3000);
      expect(errors).toEqual([{ host: 'alpha', message }]);
    });

    test('says what to check when a host refuses the connection, and logs the raw error', async () => {
      expect(await scanWithFetchFailing(Object.assign(new TypeError('Unable to connect'), { code: 'ConnectionRefused' }))).toEqual([{
        host: 'alpha',
        message: 'The agent could not be reached. Check that its container is running and that its address on the Hosts page is right, then press Refresh.',
      }]);
    });

    test.each([
      ['its certificate was rejected', Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })],
      ['it does not answer with TLS', Object.assign(new Error('The TLS handshake failed'), { code: 'EPROTO' })],
      ['it has no pinned certificate', new AgentTlsPinMissingError()],
    ])('does not call a host unreachable when %s', async (_name, cause) => {
      expect(await scanWithFetchFailing(cause)).toEqual([{ host: 'alpha', message: `Agent request failed: ${cause.message}` }]);
    });

    test('does not ask a host whose setup is not finished, and reports none of its stacks as drift', async () => {
      managedHosts = [{ ...host('alpha', true), status: 'pending' }];
      await seed({ plex: { host: 'alpha', autoDeploy: false } }, [{ path: composePath('plex'), content: PLEX_COMPOSE }]);
      unreachableHosts.add('alpha');
      using errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const pending = await scanStackDrift();

      expect(pending).toMatchObject({
        items: [],
        hostAnomalies: [],
        scanErrors: [{ host: 'alpha', message: 'Setup of this host is not finished. Choose Finish setup on the Hosts page, then press Refresh.' }],
      });
      expect(errorSpy).not.toHaveBeenCalled();

      unreachableHosts.clear();
      managedHosts = [host('alpha', true)];
      inventoryByHost.set('alpha', [{ name: 'sonarr', hasComposeFile: true, composeHash: 'h' }]);
      expect(await scanStackDrift()).toMatchObject({ items: [{ kind: 'untracked', stack: 'sonarr' }], scanErrors: [] });
    });

    test('lists an unfinished host on a new install, where the scan creates the stacks repository', async () => {
      managedHosts = [{ ...host('alpha', true), status: 'pending' }];

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');

      expect(await scanStackDrift()).toMatchObject({
        items: [],
        scanErrors: [{ host: 'alpha', message: DRIFT_HOST_SETUP_UNFINISHED_MESSAGE }],
      });
      expect(existsSync(join(repoPath, 'HEAD'))).toBe(true);
    });

    describe('time limit', () => {
      const TIMED_OUT = new DOMException('The operation timed out.', 'TimeoutError');
      let deadline: AbortController;
      let timeoutSpy: Mock<typeof AbortSignal.timeout>;
      let errorSpy: Mock<typeof console.error>;

      beforeEach(async () => {
        managedHosts = [host('alpha', true), host('beta', true)];
        await seed({});
        inventoryByHost.set('alpha', [
          { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
        ]);
        deadline = new AbortController();
        timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);
        errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      });

      afterEach(() => {
        timeoutSpy.mockRestore();
        errorSpy.mockRestore();
      });

      test('pins the sentence for a host that did not answer', async () => {
        const { DRIFT_SCAN_NO_ANSWER_MESSAGE } = await import('@/lib/stacks/stack-service');
        expect(DRIFT_SCAN_NO_ANSWER_MESSAGE).toBe(
          'The agent did not answer in time. Check that its container is running on the host, then press Refresh.',
        );
      });

      let failRequest: () => void;

      test.each<[string, () => void]>([
        ['its agent never answers', () => { silentHosts.set('beta', never); }],
        ['its aborted request fails before the scan sees the deadline', () => {
          spyOn(deadline.signal, 'addEventListener').mockImplementation(() => {});
          silentHosts.set('beta', () => new Promise((_resolve, reject) => {
            failRequest = () => reject(new Error('Agent request failed: The operation timed out.'));
          }));
        }],
        ['its keypair lookup never returns', () => { silentKeyLookups.add('beta'); }],
      ])('lists a host as timed out and still reports the others when %s', async (_label, silenceBeta) => {
        failRequest = () => {};
        silenceBeta();
        const { scanStackDrift, DRIFT_SCAN_NO_ANSWER_MESSAGE } = await import('@/lib/stacks/stack-service');
        const betaWaits = new Promise<string>((resolve) => { onWait = resolve; });
        const alphaRecorded = new Promise<string>((resolve) => { onInventoryRead = resolve; });
        const scan = scanStackDrift();
        await Promise.all([betaWaits, alphaRecorded]);
        failRequest();
        deadline.abort(TIMED_OUT);
        const report = await scan;

        expect(report.scanErrors).toEqual([{ host: 'beta', message: DRIFT_SCAN_NO_ANSWER_MESSAGE }]);
        expect(report.items).toHaveLength(1);
        expect(report.items[0]).toMatchObject({ kind: 'untracked', host: 'alpha', stack: 'plex' });
        expect(errorSpy.mock.calls.filter(([line]) => String(line).includes('drift scan failed'))).toEqual([
          ['[StackService] drift scan failed for host "beta":', 'no answer within 8 seconds'],
        ]);
      });

      test('counts the load before the hosts against the 8 seconds, and calls no agent once they are over', async () => {
        const { scanStackDrift, DRIFT_SCAN_NO_ANSWER_MESSAGE } = await import('@/lib/stacks/stack-service');
        let finishLoad: () => void = () => {};
        const loading = new Promise<void>((resolve) => {
          hostList = () => {
            resolve();
            return new Promise((done) => { finishLoad = () => done(managedHosts); });
          };
        });
        const scan = scanStackDrift();
        await loading;
        expect(timeoutSpy.mock.calls).toEqual([[8000]]);
        deadline.abort(TIMED_OUT);
        finishLoad();
        const report = await scan;

        expect(timeoutSpy).toHaveBeenCalledTimes(1);
        expect(inventoryCalls).toEqual([]);
        expect(report.scanErrors).toEqual([
          { host: 'alpha', message: DRIFT_SCAN_NO_ANSWER_MESSAGE },
          { host: 'beta', message: DRIFT_SCAN_NO_ANSWER_MESSAGE },
        ]);
      });

      test('shares one deadline between the hosts and leaves the rescan before a drift action without one', async () => {
        const { scanStackDrift, resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
        await scanStackDrift();
        expect(inventoryCalls).toEqual([
          { host: 'alpha', signal: deadline.signal },
          { host: 'beta', signal: deadline.signal },
        ]);
        expect(inventoryCalls[0].signal).toBe(deadline.signal);

        inventoryCalls = [];
        const refusal: unknown = await resolveStackDriftItem({
          host: 'beta', stack: 'plex', kind: 'content', resolution: 'trust_repo',
        }).catch((err: unknown) => err);

        expect(String(refusal)).toMatch(/no longer drifted/);
        expect(inventoryCalls).toEqual([{ host: 'beta', signal: undefined }]);
        expect(timeoutSpy).toHaveBeenCalledTimes(1);
      });
    });

    test('surfaces per-stack agent inventory errors', async () => {
      await seed({});
      inventoryErrorsByHost.set('alpha', [{ name: 'plex', message: 'permission denied' }]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.scanErrors).toEqual([
        { host: 'alpha', stack: 'plex', message: 'permission denied' },
      ]);
    });

    test('warns and reports a host anomaly when an in-sync stack host returns an empty inventory', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', []);
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.hostAnomalies).toHaveLength(1);
      expect(report.hostAnomalies[0]).toMatchObject({ host: 'alpha' });
      expect(report.hostAnomalies[0].message).toContain('repo tracks 1 stack(s) on it');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0])).toContain('alpha');
      expect(String(warnSpy.mock.calls[0][0])).toContain('1 stack(s)');
      warnSpy.mockRestore();
    });

    test('does not warn when the agent inventory is non-empty', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } }, [
        { path: composePath('plex'), content: PLEX_COMPOSE },
      ]);
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.hostAnomalies).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    test('reports a manifest entry with no compose file as a scan error, not drift', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.items).toEqual([]);
      expect(report.summary.total).toBe(0);
      expect(report.scanErrors).toEqual([
        {
          host: 'alpha',
          stack: 'plex',
          message: MISSING_REPO_COMPOSE_MESSAGE,
        },
      ]);
    });

    test('reports a missing repo compose as a scan error even when the agent lacks the stack too', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', []);

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      const report = await scanStackDrift();

      expect(report.items).toEqual([]);
      expect(report.scanErrors).toHaveLength(1);
      expect(report.scanErrors[0]).toMatchObject({ host: 'alpha', stack: 'plex' });
    });

    test('refuses to resolve a stack whose repo compose is missing', async () => {
      const headSha = await seed({ plex: { host: 'alpha', autoDeploy: true } });
      latestDeploys = [deployRecord({ commitSha: headSha })];
      inventoryByHost.set('alpha', [
        { name: 'plex', hasComposeFile: true, composeHash: await hashOf(PLEX_COMPOSE) },
      ]);

      const { resolveStackDriftItem } = await import('@/lib/stacks/stack-service');
      await expect(
        resolveStackDriftItem({ host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_repo' }),
      ).rejects.toThrow(/no longer drifted/);
    });

    test('rethrows when the manifest read fails for a reason other than absence', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      await openStacksRepository();
      const readSpy = spyOn(repoModule, 'readFileFromRepo')
        .mockResolvedValueOnce('stacks: {}\n')
        .mockRejectedValue(new Error('object store is corrupt'));

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      await expect(scanStackDrift()).rejects.toThrow('object store is corrupt');

      readSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });
});
