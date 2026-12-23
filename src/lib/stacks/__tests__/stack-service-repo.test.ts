import { describe, test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentStackInventoryEntry, AgentStackInventoryError } from '@homelab-manager/agent/types';
import type { DeployRecord } from '@/lib/deploy/types';
import type { DeployPipeline } from '@/lib/deploy/pipeline';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import type { StackManifest } from '@/lib/git/manifest';
import * as gitConfig from '@/lib/config/git-config';
import * as pipelineFactory from '@/lib/deploy/pipeline-factory';
import * as repoModule from '@/lib/git/repo';
import { initBareRepo, commitFiles, readFileFromRepo, FileNotFoundError } from '@/lib/git/repo';
import { DRIFT_HOST_TIMED_OUT_MESSAGE, MISSING_REPO_COMPOSE_MESSAGE } from '@/lib/stacks/stack-drift-service';
import { parseManifest } from '@/lib/git/manifest';
import { MANIFEST, composePath, serializeManifest } from '@/lib/stacks/stack-repo-layout';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { mockModule } from '@/lib/test/mock-module';
import { mockSetTimeout } from '@/lib/test/mock-timers';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { UNREADABLE_AGENT_REPLY_MESSAGE } from '@/lib/errors/agent-messages';
import { hostFailureMessage } from '@/lib/errors/host-failure-copy';
import { AgentTlsPinMissingError } from '@/lib/clients/agent-http';
import { AGENT_IDENTITY_HEADER } from '@homelab-manager/agent/types';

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

mockModule<typeof import('@/lib/clients/database-client')>('@/lib/clients/database-client', (real) => ({ ...real, 
  databaseConnectionManager: { getClient: () => Promise.resolve({ getPool: () => ({}) }) },
}));

mockModule<typeof import('@/lib/config/database-config')>('@/lib/config/database-config', (real) => ({ ...real,  loadDatabaseConfig: () => ({}) }));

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
    findAll = () => Promise.resolve(managedHosts);
    findByName = (name: string) => Promise.resolve(managedHosts.find((h) => h.name === name) ?? null);
  },
}));

mockModule<typeof import('@/lib/clients/agent-client')>('@/lib/clients/agent-client', (real) => {
  // `real` is live-bound, so once the mock is installed it names the mock.
  const RealAgentClient = real.AgentClient;
  return { ...real,
  AgentClient: class {
    getStackInventory: () => Promise<{
      stacks: AgentStackInventoryEntry[];
      errors: AgentStackInventoryError[];
    }>;

    constructor(opts: ConstructorParameters<typeof RealAgentClient>[0]) {
      const host = managedHosts.find((h) => h.agentUrl === opts.agentUrl)?.name ?? '';
      const fetchFailure = fetchFailures.get(host);
      if (fetchFailure) {
        const client = new RealAgentClient({ ...opts, fetchFn: mock(fetchFailure) as unknown as typeof fetch });
        this.getStackInventory = () => client.getStackInventory();
        return;
      }
      this.getStackInventory = () =>
        unreachableHosts.has(host)
          ? Promise.reject(new Error(`agent ${host} unreachable`))
          : Promise.resolve({
              stacks: inventoryByHost.get(host) ?? [],
              errors: inventoryErrorsByHost.get(host) ?? [],
            });
    }
  },
};
});

mockModule<typeof import('@/lib/database/repositories/agent-keypairs-repository')>('@/lib/database/repositories/agent-keypairs-repository', (real) => ({ ...real, 
  AgentKeypairsRepository: class {
    getPrivateKeyForHost = () => Promise.resolve({ kty: 'OKP', crv: 'Ed25519', x: 'x', d: 'd' });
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
    return commitFiles(repoPath, () => ({
      files: [{ path: MANIFEST, content: serializeManifest({ stacks }) }, ...files],
      message: 'seed',
      author: { name: 'test', email: 'test@test.com' },
    }));
  }

  beforeEach(async () => {
    latestDeploys = [];
    deployHistory = [];
    latestDeploysError = null;
    hasActiveDeploy = false;
    managedHosts = [host('alpha', true)];
    inventoryByHost = new Map();
    inventoryErrorsByHost = new Map();
    unreachableHosts = new Set();
    fetchFailures.clear();

    testDir = mkdtempSync(join(getTestTmpDir(), 'stack-service-repo-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);

    loadGitConfigSpy = spyOn(gitConfig, 'loadGitConfig').mockReturnValue({
      reposDir: testDir,
      repoName: 'test',
      repoPath,
    });
  });

  afterEach(() => {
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

    test('returns [] when no repo path is configured', async () => {
      loadGitConfigSpy.mockReturnValue({ reposDir: testDir, repoName: 'test', repoPath: '' });

      const { getStackDeployHistory } = await import('@/lib/stacks/stack-service');
      expect(await getStackDeployHistory('plex', 10)).toEqual([]);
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

  describe('getManagedHostNames', () => {
    test('returns the name of every managed host', async () => {
      managedHosts = [host('alpha', true), host('beta', false)];

      const { getManagedHostNames } = await import('@/lib/stacks/stack-service');
      expect(await getManagedHostNames()).toEqual(['alpha', 'beta']);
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
        expect(errorSpy).toHaveBeenCalledWith('[StackService] drift scan failed for host "alpha":', expect.objectContaining({ message: loggedMessage }));
        return scanErrors;
      } finally {
        timers.restore();
      }
    }

    const scanWithFetchFailing = (cause: Error) => scanWithFetch(() => Promise.reject(cause), `Agent request failed: ${cause.message}`);

    test.each([
      ['something that is not the agent answers and then holds its body open', 401, {}, hostFailureMessage('agent_not_answering', 'HTTP 401')],
      ['the agent answers and then holds its body open', 200, { [AGENT_IDENTITY_HEADER]: '1' }, DRIFT_HOST_TIMED_OUT_MESSAGE],
    ])('says what happened when %s', async (_name, status, headers, message) => {
      using timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation(() => {
        const deadline = new AbortController();
        queueMicrotask(() => deadline.abort());
        return deadline.signal;
      });
      const stalled = () => Promise.resolve(new Response(new ReadableStream({
        start: (controller) => { if (status === 200) controller.error(new DOMException('The operation timed out.', 'TimeoutError')); },
      }), { status, headers }));

      const errors = await scanWithFetch(stalled, status === 200 ? UNREADABLE_AGENT_REPLY_MESSAGE : message);

      expect(timeoutSpy).toHaveBeenCalled();
      expect(errors).toEqual([{ host: 'alpha', message }]);
    });

    test('says what to check when a host does not answer in time, and logs the raw error', async () => {
      expect(await scanWithFetchFailing(new DOMException('The operation timed out.', 'TimeoutError'))).toEqual([{
        host: 'alpha',
        message: 'The agent did not answer in time. Check that its container is running on the host, then press Refresh.',
      }]);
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
      const readSpy = spyOn(repoModule, 'readFileFromRepo').mockRejectedValue(
        new Error('object store is corrupt'),
      );

      const { scanStackDrift } = await import('@/lib/stacks/stack-service');
      await expect(scanStackDrift()).rejects.toThrow('object store is corrupt');

      readSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });
});
