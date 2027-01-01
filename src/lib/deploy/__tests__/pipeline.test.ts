import { describe, it, expect, afterEach, beforeEach, mock, spyOn } from 'bun:test';
import { liveDeploys } from '@/lib/deploy/live-deploys';
import type { ComposeRunListener } from '@/lib/clients/agent-compose-stream';
import { DeployPipeline, type StackRepoWriter } from '../pipeline';
import { STACKS_ACTION_REFUSED_MESSAGE, STACKS_REPOSITORY_MISSING_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import type { DeployRecord, DeployRequest, DeployStatus, ManagedHost, SecretResolver } from '@/lib/deploy/types';
import { DeployRecordMissingError, type DeployRepository } from '@/lib/database/repositories/deploy-repository';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';
import type { HostRepository } from '@/lib/database/repositories/host-repository';
import { AgentClientError, type AgentClient } from '@/lib/clients/agent-client';
import { computeHash } from '@/lib/deploy/change-detection';
import { cancelledDeployMessage, hostNotAnsweringMessage } from '@/lib/errors/agent-messages';
import { runningDeploys, type CancelState } from '@/lib/deploy/running-deploys';
import { foreignEnvFileMessage } from '@/lib/errors/agent-route-failure-copy';

const defaultPendingRecord = {
  id: 42,
  stack: 'plex',
  host: 'homeserver',
  commitSha: 'abc123',
  composeHash: '',
  envHash: '',
  status: 'pending' as const,
  trigger: 'git_push' as const,
  action: 'deploy' as const,
  forceRecreate: false,
  logs: null,
  createdAt: new Date(),
  startedAt: null,
  postSuccess: null,
};

function createMockStackRepoWriter(): StackRepoWriter & { removeStackFromManifest: ReturnType<typeof mock> } {
  return {
    removeStackFromManifest: mock().mockResolvedValue({ commitSha: 'commit-xyz' }),
    hasStackOnHost: mock().mockResolvedValue(true),
    commitContains: mock().mockResolvedValue(false),
  } as StackRepoWriter & { removeStackFromManifest: ReturnType<typeof mock> };
}

function createMockDeployRepo(overrides: Partial<DeployRepository> = {}): DeployRepository {
  const repo: DeployRepository = {
    insertDeploy: mock().mockResolvedValue(1),
    insertDeployIfNoActive: mock().mockResolvedValue(1),
    updateStatus: mock().mockResolvedValue(undefined),
    recordSentEnv: mock().mockResolvedValue(undefined),
    getSentEnvHashes: mock().mockResolvedValue([]),
    clearPostSuccess: mock().mockResolvedValue(undefined),
    claimPending: mock().mockResolvedValue(true),
    getById: mock().mockResolvedValue(defaultPendingRecord),
    getLatestSuccessful: mock().mockResolvedValue(null),
    hasActiveDeployForStack: mock().mockResolvedValue(false),
    getActiveDeploy: mock().mockResolvedValue(null),
    deduplicatePending: mock().mockResolvedValue(undefined),
    enqueueDeploy: mock().mockResolvedValue(true),
    dequeueDeploy: mock().mockResolvedValue(null),
    recordQueuedDeploy: mock().mockResolvedValue(99),
    clearQueuedDeploy: mock().mockResolvedValue(undefined),
    getDeployHistory: mock().mockResolvedValue([]),
    getPendingDeploys: mock().mockResolvedValue([]),
    getLatestDeployPerStack: mock().mockResolvedValue([]),
    notifyStackChange: mock().mockResolvedValue(undefined),
    getLatestRun: mock((stack: string, host: string) => repo.getLatestSuccessful(stack, host)),
    ...overrides,
  } as unknown as DeployRepository;
  return repo;
}

function createMockHostsRepo(host: ManagedHost | null = null): HostRepository {
  return {
    findByName: mock().mockResolvedValue(host),
    findAll: mock().mockResolvedValue(host ? [host] : []),
    create: mock().mockResolvedValue(host),
    updateStatus: mock().mockResolvedValue(undefined),
    updateAgentInfo: mock().mockResolvedValue(undefined),
  } as unknown as HostRepository;
}

function mockAgentMethods(success: boolean) {
  return {
    deploy: mock().mockResolvedValue({ success, logs: success ? 'deployed ok' : 'deploy failed' }),
    teardown: mock().mockResolvedValue({ success, logs: 'torn down' }),
    update: mock().mockResolvedValue({ success, logs: success ? 'updated ok' : 'update failed' }),
    health: mock().mockResolvedValue({ status: 'healthy', version: '0.1.0' }),
  };
}

function createMockAgentClient(success = true): AgentClient {
  return mockAgentMethods(success) as unknown as AgentClient;
}

function createMockSecretResolver(): SecretResolver {
  return {
    resolve: mock().mockResolvedValue({}),
  };
}

const testHost: ManagedHost = {
  id: 1,
  name: 'homeserver',
  agentUrl: 'http://agent:9090',
  capabilities: { docker: true },
  agentVersion: '0.1.0',
  agentImage: null,
  agentImageTag: null,
  agentImageDigest: null,
  agentOutOfDate: false,
  failure: null,
  status: 'healthy',
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSweptAt: null,
  agentUpdate: null,
  tlsEnrollment: null,
};

const testRequest: DeployRequest = {
  stack: 'plex',
  host: 'homeserver',
  composeContent: 'version: "3"\nservices:\n  plex:\n    image: plexinc/pms-docker',
  commitSha: 'abc123',
  envContent: '',
  action: 'deploy',
  trigger: 'git_push',
  autoApproved: true,
};

describe('DeployPipeline', () => {
  let deployRepo: ReturnType<typeof createMockDeployRepo>;
  let hostsRepo: ReturnType<typeof createMockHostsRepo>;
  let agentClientFactory: ReturnType<typeof mock>;
  let secretResolver: SecretResolver;
  let pipeline: DeployPipeline;
  let stackRepoWriter: ReturnType<typeof createMockStackRepoWriter>;
  let detached: Array<Promise<void>>;

  function detachCollector() {
    return (fn: () => Promise<void>) => {
      detached.push(fn());
    };
  }

  async function drainDetached() {
    const pending = detached;
    detached = [];
    await Promise.all(pending);
  }

  function recorded(): { status: DeployStatus; logs: string } {
    const [, status, logs] = (deployRepo.updateStatus as ReturnType<typeof mock>).mock.calls.at(-1) as [number, DeployStatus, string];
    return { status, logs };
  }

  /** Runs an action that answers at once and returns the result it records later. */
  async function runInBackground(start: Promise<{ status: DeployStatus }>): Promise<{ status: DeployStatus; logs: string }> {
    expect((await start).status).toBe('in_progress');
    await drainDetached();
    return recorded();
  }

  beforeEach(() => {
    detached = [];
    deployRepo = createMockDeployRepo();
    hostsRepo = createMockHostsRepo(testHost);
    const mockAgent = createMockAgentClient(true);
    agentClientFactory = mock().mockReturnValue(mockAgent);
    secretResolver = createMockSecretResolver();
    stackRepoWriter = createMockStackRepoWriter();
    pipeline = new DeployPipeline({
      hostAnswers: async () => true,
      deployRepo: deployRepo as unknown as DeployRepository,
      hostsRepo: hostsRepo as unknown as HostRepository,
      agentClientFactory,
      secretResolver,
      tokenResolver: async () => async () => 'mock-jwt',
      stackRepoWriter,
      runDetached: detachCollector(),
    });
  });

  describe('host check before an action', () => {
    const NOT_ANSWERING = hostNotAnsweringMessage('homeserver');
    const base = { stack: 'plex', host: 'homeserver', commitSha: 'abc123', autoApproved: true };
    const content = { composeContent: testRequest.composeContent, envContent: '' };
    const requests: Array<[string, DeployRequest]> = [
      ['a deploy', { ...base, ...content, action: 'deploy', trigger: 'ui' }],
      ['an image update', { ...base, ...content, action: 'update', trigger: 'ui' }],
      ['a teardown', { ...base, action: 'teardown', trigger: 'ui' }],
      ['a push', { ...base, ...content, action: 'deploy', trigger: 'git_push' }],
      ['a rollback', { ...base, ...content, action: 'deploy', trigger: 'manual_rollback', forceRecreate: true }],
    ];
    let agent: ReturnType<typeof mockAgentMethods>;
    let hostAnswers: ReturnType<typeof mock<() => Promise<boolean>>>;

    function pipelineWith(host: ManagedHost, tokenResolver = async () => async () => 'mock-jwt'): DeployPipeline {
      return new DeployPipeline({
        deployRepo,
        hostsRepo: createMockHostsRepo(host),
        agentClientFactory: mock().mockReturnValue(agent),
        hostAnswers,
        secretResolver,
        tokenResolver,
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
    }

    function expectFailedWithNothingSent(request: DeployRequest): void {
      expect(agent.deploy).not.toHaveBeenCalled();
      expect(agent.update).not.toHaveBeenCalled();
      expect(agent.teardown).not.toHaveBeenCalled();
      expect(deployRepo.recordSentEnv).not.toHaveBeenCalled();
      expect(deployRepo.updateStatus).toHaveBeenLastCalledWith(1, 'failed', NOT_ANSWERING);
      expect(deployRepo.notifyStackChange).toHaveBeenLastCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: request.action,
        trigger: request.trigger,
        message: NOT_ANSWERING,
      });
    }

    beforeEach(() => {
      agent = mockAgentMethods(true);
      hostAnswers = mock(async () => false);
      spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      mock.restore();
    });

    it.each(requests)('fails %s without sending anything when the host does not answer', async (_name, request) => {
      await pipelineWith(testHost).execute(request);
      await drainDetached();
      expectFailedWithNothingSent(request);
    });

    it.each(requests)('fails %s the same way after an approval', async (_name, request) => {
      await pipelineWith(testHost).resumePending(1, testHost, request);
      await drainDetached();
      expectFailedWithNothingSent(request);
    });

    it('asks again for each action and goes by the answer, not by the stored offline status', async () => {
      const offline: ManagedHost = { ...testHost, status: 'unhealthy', failure: { code: 'offline', detail: '' } };
      const pipelineUnderTest = pipelineWith(offline);
      expect((await pipelineUnderTest.execute(testRequest)).status).toBe('failed');

      hostAnswers.mockResolvedValue(true);
      expect((await pipelineUnderTest.execute(testRequest)).status).toBe('succeeded');
      expect(hostAnswers).toHaveBeenCalledTimes(2);
      expect(agent.deploy).toHaveBeenCalledTimes(1);
    });

    it('names a missing keypair before it asks the host', async () => {
      const result = await pipelineWith(testHost, () => Promise.reject(new Error('no keypair'))).execute(testRequest);
      expect(result.logs).toBe('no keypair');
      expect(hostAnswers).not.toHaveBeenCalled();
    });
  });

  describe('execute', () => {
    it('runs the full pipeline for a deploy action', async () => {
      const result = await pipeline.execute(testRequest);

      expect(result.status).toBe('succeeded');
      expect(result.logs).toBe('deployed ok');
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(1);
      expect(deployRepo.updateStatus).toHaveBeenCalledTimes(2); // in_progress + succeeded
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'succeeded',
        action: 'deploy',
        trigger: 'git_push',
      });
    });

    it('returns no_change when compose and env are unchanged', async () => {
      const previousDeploy: DeployRecord = {
        id: 1,
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'prev',
        composeHash: '',
        envHash: '',
        status: 'succeeded',
        trigger: 'git_push',
        action: 'deploy',
        forceRecreate: false,
        logs: null,
        createdAt: new Date(),
        startedAt: null,
        postSuccess: null,
      };
      // We need the hashes to match -- compute from the same content
      const { computeHash } = await import('@/lib/deploy/change-detection');
      previousDeploy.composeHash = computeHash(testRequest.composeContent);
      previousDeploy.envHash = computeHash(testRequest.envContent);

      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue(previousDeploy) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('no_change');
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'no_change',
        action: 'deploy',
        trigger: 'git_push',
      });
      expect(agentClientFactory).not.toHaveBeenCalled();
    });

    it('dispatches an unchanged git_push deploy when forceRecreate is set', async () => {
      const previousDeploy: DeployRecord = {
        id: 1,
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'prev',
        composeHash: '',
        envHash: '',
        status: 'succeeded',
        trigger: 'git_push',
        action: 'deploy',
        forceRecreate: false,
        logs: null,
        createdAt: new Date(),
        startedAt: null,
        postSuccess: null,
      };
      const { computeHash } = await import('@/lib/deploy/change-detection');
      previousDeploy.composeHash = computeHash(testRequest.composeContent);
      previousDeploy.envHash = computeHash(testRequest.envContent);

      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue(previousDeploy) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const forcedGitPushRequest: DeployRequest = { ...testRequest, forceRecreate: true };
      const result = await pipeline.execute(forcedGitPushRequest);

      expect(result.status).toBe('succeeded');
      expect(agentClientFactory).toHaveBeenCalled();
    });

    it('dispatches and records succeeded with populated hashes when content is unchanged but trigger is ui', async () => {
      const previousDeploy: DeployRecord = {
        id: 1,
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'prev',
        composeHash: '',
        envHash: '',
        status: 'succeeded',
        trigger: 'ui',
        action: 'deploy',
        forceRecreate: false,
        logs: null,
        createdAt: new Date(),
        startedAt: null,
        postSuccess: null,
      };
      const { computeHash } = await import('@/lib/deploy/change-detection');
      previousDeploy.composeHash = computeHash(testRequest.composeContent);
      previousDeploy.envHash = computeHash(testRequest.envContent);

      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue(previousDeploy) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const uiRequest: DeployRequest = { ...testRequest, trigger: 'ui' };
      const result = await runInBackground(pipeline.execute(uiRequest));

      expect(result.status).toBe('succeeded');
      expect(agentClientFactory).toHaveBeenCalled();
      const insertCall = (deployRepo.insertDeployIfNoActive as ReturnType<typeof mock>).mock.calls[0][0];
      expect(insertCall.composeHash).toBe(computeHash(testRequest.composeContent));
      expect(insertCall.envHash).toBe(computeHash(testRequest.envContent));
    });

    it('records failed when an unchanged ui deploy is dispatched to a failing agent', async () => {
      const previousDeploy: DeployRecord = {
        id: 1,
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'prev',
        composeHash: '',
        envHash: '',
        status: 'succeeded',
        trigger: 'ui',
        action: 'deploy',
        forceRecreate: false,
        logs: null,
        createdAt: new Date(),
        startedAt: null,
        postSuccess: null,
      };
      const { computeHash } = await import('@/lib/deploy/change-detection');
      previousDeploy.composeHash = computeHash(testRequest.composeContent);
      previousDeploy.envHash = computeHash(testRequest.envContent);

      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue(previousDeploy) as any,
      });
      const failAgent = createMockAgentClient(false);
      agentClientFactory = mock().mockReturnValue(failAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const uiRequest: DeployRequest = { ...testRequest, trigger: 'ui' };
      const result = await runInBackground(pipeline.execute(uiRequest));

      expect(result.status).toBe('failed');
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: 'deploy',
        trigger: 'ui',
        message: 'deploy failed',
      });
    });

    it('fails validation when host is not found', async () => {
      hostsRepo = createMockHostsRepo(null);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await expect(pipeline.execute(testRequest)).rejects.toThrow('not found in managed_hosts');
    });

    it('queues a blocked git push instead of failing', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('queued');
      expect(result.logs).toContain('queued commit abc123');
      expect(deployRepo.enqueueDeploy).toHaveBeenCalledWith(testRequest, undefined);
      // No deploy ran: nothing dispatched to the agent
      expect(agentClientFactory).not.toHaveBeenCalled();
    });

    it('records a queued history row so a blocked push is visible', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.deployId).toBe(99);
      const recordCall = (deployRepo.recordQueuedDeploy as ReturnType<typeof mock>).mock.calls[0] as [any];
      expect(recordCall[0]).toMatchObject({ stack: 'plex', host: 'homeserver', commitSha: 'abc123', status: 'queued' });
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 99,
        status: 'queued',
        action: 'deploy',
        trigger: 'git_push',
        message: expect.stringContaining('queued commit abc123'),
      });
    });

    it('still reports queued when the history marker cannot be written', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        recordQueuedDeploy: mock().mockRejectedValue(new Error('db down')) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('queued');
      expect(result.deployId).toBeUndefined();
    });

    it('reports no_change when a newer push already won the queue slot', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        enqueueDeploy: mock().mockResolvedValue(false) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('no_change');
      expect(result.logs).toContain('superseded');
      expect(deployRepo.recordQueuedDeploy).not.toHaveBeenCalled();
    });

    it('rejects a blocked UI deploy with an immediate failed response', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const uiRequest: DeployRequest = { ...testRequest, trigger: 'ui' };
      const result = await pipeline.execute(uiRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('active deploy');
      expect(deployRepo.enqueueDeploy).not.toHaveBeenCalled();
    });

    it('names the in-progress deploy that blocks a UI trigger', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        getActiveDeploy: mock().mockResolvedValue({
          ...defaultPendingRecord,
          id: 42,
          status: 'in_progress',
          action: 'update',
          createdAt: new Date(Date.now() - 10 * 60_000),
          startedAt: new Date(Date.now() - 3 * 60_000),
        }) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute({ ...testRequest, trigger: 'ui' });
      expect(result.status).toBe('failed');
      expect(result.deployId).toBeUndefined();
      expect(result.logs).toBe(
        'Stack "plex" already has an image update (#42) in progress, running for 3m. Wait for it to finish before starting another.',
      );
    });

    it('ages a legacy row without started_at from its creation time', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        getActiveDeploy: mock().mockResolvedValue({
          ...defaultPendingRecord,
          id: 43,
          status: 'in_progress',
          createdAt: new Date(Date.now() - 5 * 60_000),
          startedAt: null,
        }) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute({ ...testRequest, trigger: 'ui' });
      expect(result.logs).toContain('a deploy (#43) in progress, running for 5m');
    });

    it('points a blocked UI trigger at the Deploys tab when the active row awaits approval', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        getActiveDeploy: mock().mockResolvedValue({ ...defaultPendingRecord, id: 7, status: 'pending' }) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute({ ...testRequest, trigger: 'ui' });
      expect(result.logs).toBe(
        'Stack "plex" has a deploy (#7) awaiting approval. Approve or reject it in the Deploys tab first.',
      );
    });

    describe('with a commit to write first', () => {
      const rollback: DeployRequest = { ...testRequest, commitSha: 'old', trigger: 'manual_rollback' };
      let steps: string[];
      let deployedCommits: string[];
      const commit = () => { steps.push('commit'); return Promise.resolve('new'); };
      const fullDisk = () => Promise.reject(new Error('disk full'));

      beforeEach(() => {
        steps = [];
        deployedCommits = [];
        deployRepo.insertDeployIfNoActive = mock(async ({ commitSha }: { commitSha: string }) => {
          steps.push('take the entry');
          deployedCommits.push(commitSha);
          return 7;
        });
        deployRepo.setCommitSha = mock(async (id: number, sha: string) => { steps.push(`entry ${id} has ${sha}`); });
        deployRepo.recordSentEnv = mock(async () => { steps.push('deploy'); });
      });

      it('commits once the deploy can no longer be refused, and before it starts', async () => {
        await runInBackground(pipeline.execute(rollback, undefined, commit));
        expect(steps).toEqual(['take the entry', 'commit', 'entry 7 has new', 'deploy']);
      });

      it('makes no commit when another deploy is in the way', async () => {
        deployRepo.insertDeployIfNoActive = mock().mockResolvedValue(null);
        expect(await pipeline.execute(rollback, undefined, commit)).not.toHaveProperty('deployId');
        expect(steps).toEqual([]);
      });

      it('makes no commit and no entry when a secret cannot be read', async () => {
        secretResolver.resolve = mock().mockRejectedValue(new Error('cannot decrypt'));
        const attempt = pipeline.execute({ ...rollback, composeContent: 'image: plex:${TAG}' }, undefined, commit);
        expect(await attempt.catch((err: unknown) => err)).toEqual(new Error('cannot decrypt'));
        expect(steps).toEqual([]);
      });

      it('deploys nothing and records why when the commit fails', async () => {
        const result = await pipeline.execute(rollback, undefined, fullDisk);
        await drainDetached();
        expect(result).toEqual({ status: 'failed', logs: 'disk full', deployId: 7 });
        expect(deployRepo.updateStatus).toHaveBeenLastCalledWith(7, 'failed', 'disk full');
        expect(steps).toEqual(['take the entry']);
      });

      describe('and a push that waits', () => {
        /** The database as the pipeline sees it once the rollback has ended. */
        function pushWaits(rollbackCommit: string) {
          deployRepo.dequeueDeploy = mock().mockResolvedValueOnce({ request: { ...testRequest, commitSha: 'pushed' }, queuedAt: new Date() }).mockResolvedValue(null);
          deployRepo.getLatestRun = mock().mockResolvedValue({ ...defaultPendingRecord, trigger: 'manual_rollback', commitSha: rollbackCommit, status: 'succeeded' });
          stackRepoWriter.commitContains = mock(async (commitSha: string, earlier: string) => commitSha === 'new' && earlier === 'pushed');
        }

        it.each([
          ['succeeds', () => Promise.resolve({ success: true, logs: '' })],
          ['fails', () => Promise.reject(new Error('agent gone'))],
        ])('drops a push that landed before the commit, when the rollback %s', async (_name, answer) => {
          const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
          agentClientFactory.mockResolvedValue({ ...mockAgentMethods(true), deploy: mock(answer) });
          pushWaits('new');
          await runInBackground(pipeline.execute(rollback, undefined, commit));
          errorSpy.mockRestore();
          expect(deployedCommits).toEqual(['old']);
          expect(deployRepo.clearQueuedDeploy).toHaveBeenCalledWith('plex', 'homeserver');
        });

        it('deploys a push that landed after the commit', async () => {
          pushWaits('new');
          stackRepoWriter.commitContains = mock().mockResolvedValue(false);
          await runInBackground(pipeline.execute(rollback, undefined, commit));
          expect(deployedCommits).toEqual(['old', 'pushed']);
        });

        it('deploys the push when the commit fails', async () => {
          pushWaits('old');
          await pipeline.execute(rollback, undefined, fullDisk);
          await drainDetached();
          expect(deployedCommits).toEqual(['old', 'pushed']);
        });

        it('deploys the push when the repository cannot be read', async () => {
          const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
          pushWaits('new');
          stackRepoWriter.commitContains = mock().mockRejectedValue(new Error('no repository'));
          await runInBackground(pipeline.execute(rollback, undefined, commit));
          errorSpy.mockRestore();
          expect(deployedCommits).toEqual(['old', 'pushed']);
        });
      });
    });

    it('falls back to the generic conflict message when the active row cannot be read', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        getActiveDeploy: mock().mockRejectedValue(new Error('db down')) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute({ ...testRequest, trigger: 'ui' });
      expect(result.logs).toBe('Stack "plex" already has an active deploy');
      errorSpy.mockRestore();
    });

    it('broadcasts the in_progress transition before dispatching', async () => {
      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      const statuses = (deployRepo.notifyStackChange as ReturnType<typeof mock>).mock.calls.map(
        (call) => (call as [string, string, { status: string }])[2].status,
      );
      expect(statuses).toEqual(['in_progress', 'succeeded']);
    });

    it('returns failed when queueing a blocked git push fails', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
        enqueueDeploy: mock().mockRejectedValue(new Error('db down')) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('queueing failed');
    });

    it('creates a pending record for non-auto-approved requests', async () => {
      const manualRequest = { ...testRequest, autoApproved: false };
      const result = await pipeline.execute(manualRequest);

      expect(result.status).toBe('pending');
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(1);
      // Should NOT have dispatched to agent
      expect(agentClientFactory).not.toHaveBeenCalled();
    });

    it('records failure when agent dispatch fails', async () => {
      const failAgent = createMockAgentClient(false);
      agentClientFactory = mock().mockReturnValue(failAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: 'deploy',
        trigger: 'git_push',
        message: 'deploy failed',
      });
    });

    it('handles teardown action', async () => {
      const teardownRequest = { ...testRequest, action: 'teardown' as const };
      const result = await pipeline.execute(teardownRequest);

      expect(result.status).toBe('succeeded');
      const agent = agentClientFactory.mock.results[0].value;
      expect(agent.teardown).toHaveBeenCalled();
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'succeeded',
        action: 'teardown',
        trigger: 'git_push',
      });
    });

    it('resolves secrets and builds env content', async () => {
      const composeWithVars = 'services:\n  app:\n    environment:\n      - TOKEN=${API_TOKEN}';
      const requestWithVars = { ...testRequest, composeContent: composeWithVars };

      const resolver: SecretResolver = {
        resolve: mock().mockResolvedValue({ API_TOKEN: 'secret-value' }),
      };
      const mockAgent = createMockAgentClient(true);
      const capturedFactory = mock().mockReturnValue(mockAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory: capturedFactory,
        secretResolver: resolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(requestWithVars);
      expect(result.status).toBe('succeeded');
      expect(resolver.resolve).toHaveBeenCalledWith('plex', ['API_TOKEN']);
      // Verify the resolved secret was passed to the agent deploy call
      const deployCall = (mockAgent.deploy as ReturnType<typeof mock>).mock.calls[0] as [any];
      expect(deployCall[0].envContent).toContain("API_TOKEN='secret-value'");
    });

    describe('env content', () => {
      async function envContentFor(composeContent: string, stored: Record<string, string>, envContent = ''): Promise<string> {
        const agent = createMockAgentClient(true);
        pipeline = new DeployPipeline({
          hostAnswers: async () => true,
          deployRepo: deployRepo as unknown as DeployRepository,
          hostsRepo: hostsRepo as unknown as HostRepository,
          agentClientFactory: mock().mockReturnValue(agent),
          secretResolver: {
            resolve: async (_stack, names) => Object.fromEntries(names.filter((name) => name in stored).map((name) => [name, stored[name]])),
          },
          tokenResolver: async () => async () => 'mock-jwt',
          stackRepoWriter: createMockStackRepoWriter(),
          runDetached: detachCollector(),
        });
        await pipeline.execute({ ...testRequest, action: 'deploy', composeContent, envContent });
        return (agent.deploy as ReturnType<typeof mock<AgentClient['deploy']>>).mock.calls[0][0].envContent;
      }

      it.each([
        ['an apostrophe', "it's", `V="it's"`],
        ['a double quote', 'a"b', `V='a"b'`],
        ['a backtick', 'a`b`', "V='a`b`'"],
        ['a hash', 'a #b', "V='a #b'"],
        ['dollar signs', '$NAME ${NAME} $$', "V='$NAME ${NAME} $$'"],
        ['a backslash at the end', 'end\\', String.raw`V="end\\"`],
        ['a typed \\n', String.raw`a\nb`, String.raw`V='a\nb'`],
        ['spaces at both ends', '  a  ', "V='  a  '"],
        ['nothing', '', "V=''"],
        ['several lines', 'a\nb\r\nc\n', String.raw`V="a\nb\r\nc\n"`],
        ['a NUL, which no environment can hold', 'a\0b', "V='ab'"],
        ['an apostrophe and characters that need escaping', `'$"\\`, String.raw`V="'\$\"\\"`],
      ])('writes a value with %s so that Compose reads it back unchanged', async (_what, value, line) => {
        expect(await envContentFor('image: ${V}', { V: value })).toBe(line);
      });

      it('passes on $NAME and names listed without a value', async () => {
        const compose = 'services:\n  a:\n    image: $BARE\n    environment:\n      - LISTED\n  b:\n    environment:\n      MAPPED:';
        expect(await envContentFor(compose, { BARE: 'b', LISTED: 'l', MAPPED: 'm', UNUSED: 'u' }))
          .toBe("BARE='b'\nLISTED='l'\nMAPPED='m'");
      });

      it.each([
        ['listed without a value', 'services:\n  a:\n    environment:\n      - V'],
        ['written as $V', 'image: $V'],
        ['only inside the default of another', 'image: ${A:-${V-dflt}}'],
        ['listed and written as $V', 'services:\n  a:\n    image: $V\n    environment:\n      - V'],
      ])('leaves out an empty value of a name that is %s', async (_what, compose) => {
        expect(await envContentFor(compose, { V: '' })).toBe('');
      });

      it('keeps an empty value of a name that is listed and also written as ${NAME}', async () => {
        const compose = 'services:\n  a:\n    image: ${V?missing}\n    environment:\n      - V';
        expect(await envContentFor(compose, { V: '' })).toBe("V=''");
      });

      it('passes on the stored value of $${NAME}, which a service with env_file: .env may read', async () => {
        const compose = 'services:\n  a:\n    env_file: .env\n    command: echo $${V}';
        expect(await envContentFor(compose, { V: 'v' })).toBe("V='v'");
        expect(await envContentFor(compose, {})).toBe('');
      });

      it('puts env content of the request last, so that it wins over a stored value', async () => {
        expect(await envContentFor('image: ${V}', { V: 'stored' }, "V='given'")).toBe(`V='stored'\nV='given'`);
      });
    });

    describe("the user's own .env file", () => {
      const COMPOSE = 'services:\n  a:\n    image: ${A?missing}\n    environment:\n      - B=${B}';

      function pipelineFor(agent: AgentClient, secrets: Record<string, string>): DeployPipeline {
        return new DeployPipeline({
          hostAnswers: async () => true,
          deployRepo,
          hostsRepo,
          agentClientFactory: mock().mockReturnValue(agent),
          secretResolver: { resolve: () => Promise.resolve(secrets) },
          tokenResolver: async () => async () => 'mock-jwt',
          stackRepoWriter: createMockStackRepoWriter(),
          runDetached: detachCollector(),
        });
      }

      function requestFor(action: 'deploy' | 'update', trigger: DeployRequest['trigger'] = 'ui'): DeployRequest {
        const { stack, host, commitSha } = testRequest;
        return { stack, host, commitSha, trigger, autoApproved: true, action, composeContent: COMPOSE, envContent: '' };
      }

      for (const action of ['deploy', 'update'] as const) {
        it.each([
          ['every variable is empty', { A: '', B: '' }, "A=''\nB=''", false],
          ['nothing is stored', {}, '', false],
          ['one variable has a value', { A: '', B: 'b' }, "A=''\nB='b'", true],
        ])(`${action} tells the agent whether there are values when %s`, async (_when, secrets, envContent, hasValues) => {
          deployRepo = createMockDeployRepo({ getSentEnvHashes: mock().mockResolvedValue(['earlier', 'this']) });
          const agent = createMockAgentClient();
          await pipelineFor(agent, secrets).execute(requestFor(action));
          await drainDetached();

          expect(agent[action]).toHaveBeenCalledWith(
            expect.objectContaining({ envContent, envFileCheck: { sentHashes: ['earlier', 'this'], hasValues } }),
            expect.any(Function),
          );
          expect(deployRepo.getSentEnvHashes).toHaveBeenCalledWith('plex', 'homeserver');
        });

        it(`${action} says what to do when the host has an .env file the app did not write`, async () => {
          const refusal = new AgentClientError('Agent returned 409: raw', 409, 'http://agent:9090', false, 'foreign_env_file');
          const agent = createMockAgentClient();
          (agent[action] as ReturnType<typeof mock>).mockRejectedValue(refusal);
          await pipelineFor(agent, { A: 'a' }).execute(requestFor(action));
          await drainDetached();

          const message = foreignEnvFileMessage('homeserver');
          expect(deployRepo.updateStatus).toHaveBeenLastCalledWith(1, 'failed', message);
          expect(deployRepo.notifyStackChange).toHaveBeenLastCalledWith('plex', 'homeserver', expect.objectContaining({ status: 'failed', message }));
        });
      }

      it.each([
        ['a rollback', 1, (p: DeployPipeline) => p.execute(requestFor('deploy', 'manual_rollback'))],
        ['an approved deploy, whose secrets may have changed while it waited', 42, (p: DeployPipeline) => p.resumePending(42, testHost, requestFor('deploy'))],
      ])('records what is sent before the agent gets it, for %s', async (_what, deployId, run) => {
        const order: string[] = [];
        deployRepo = createMockDeployRepo({
          recordSentEnv: mock(async (id: number, hash: string) => { order.push(`record ${id} ${hash}`); }),
          getSentEnvHashes: mock(async () => { order.push('read'); return []; }),
        });
        const agent = createMockAgentClient();
        (agent.deploy as ReturnType<typeof mock>).mockImplementation(async () => { order.push('send'); return { success: true, logs: '' }; });
        await run(pipelineFor(agent, { A: 'a' }));
        await drainDetached();

        expect(order).toEqual([`record ${deployId} ${computeHash("A='a'")}`, 'read', 'send']);
      });

      it('sends nothing when the hash cannot be recorded', async () => {
        deployRepo = createMockDeployRepo({ recordSentEnv: mock().mockRejectedValue(new Error('database gone')) });
        const agent = createMockAgentClient();
        const result = await runInBackground(pipelineFor(agent, { A: 'a' }).execute(requestFor('deploy')));

        expect(result).toMatchObject({ status: 'failed', logs: 'database gone' });
        expect(agent.deploy).not.toHaveBeenCalled();
      });
    });

    it('keeps a value out of the log and the recorded failure when the dispatch fails', async () => {
      const consoleError = spyOn(console, 'error').mockImplementation(() => {});
      const agent = createMockAgentClient(true);
      agent.deploy = mock().mockRejectedValue(new Error('agent unreachable'));
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory: mock().mockReturnValue(agent),
        secretResolver: { resolve: async () => ({ V: "it's-secret" }) },
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
      try {
        const result = await pipeline.execute({ ...testRequest, action: 'deploy', composeContent: 'image: ${V}', envContent: '' });
        expect(result.status).toBe('failed');
        const written = JSON.stringify([
          result,
          consoleError.mock.calls.map((call) => call.map(String)),
          (deployRepo.updateStatus as ReturnType<typeof mock>).mock.calls,
          (deployRepo.notifyStackChange as ReturnType<typeof mock>).mock.calls,
        ]);
        expect(written).toContain('agent unreachable');
        expect(written).not.toContain('secret');
      } finally {
        consoleError.mockRestore();
      }
    });

    it('waits for the result of a push, so that the stacks of one push deploy one after the other', async () => {
      const agent = createMockAgentClient();
      const done = Promise.withResolvers<{ success: boolean; logs: string }>();
      const sent = Promise.withResolvers<null>();
      agent.deploy = mock(() => { sent.resolve(null); return done.promise; });
      agentClientFactory.mockReturnValue(agent);
      let answered = false;
      const push = pipeline.execute(testRequest).finally(() => { answered = true; });
      await sent.promise;
      expect(answered).toBe(false);
      done.resolve({ success: true, logs: '' });
      expect((await push).status).toBe('succeeded');
    });

    describe('while the database is down', () => {
      const down = () => Promise.reject(new Error('connection refused'));
      let timers: TimerMock;
      let errorSpy: ReturnType<typeof spyOn<typeof console, 'error'>>;

      beforeEach(() => {
        timers = mockSetTimeout({ fireImmediately: true });
        errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      });

      afterEach(() => {
        timers.restore();
        errorSpy.mockRestore();
      });

      it('writes the result again until the database takes it, and only then starts the waiting push', async () => {
        const order: string[] = [];
        const updateStatus = mock(async (_id: number, status: DeployStatus) => { order.push(status); });
        updateStatus.mockImplementationOnce(async () => undefined);
        for (let i = 0; i < 10; i++) updateStatus.mockImplementationOnce(down);
        deployRepo.updateStatus = updateStatus;
        deployRepo.dequeueDeploy = mock(async () => { order.push('waiting push'); return null; }).mockResolvedValueOnce(null);

        await runInBackground(pipeline.execute({ ...testRequest, trigger: 'ui' }));

        expect(updateStatus).toHaveBeenCalledTimes(12);
        expect(order).toEqual(['succeeded', 'waiting push']);
      });

      it('gives up on a record that no longer exists', async () => {
        const updateStatus = mock().mockResolvedValueOnce(undefined).mockRejectedValue(new DeployRecordMissingError('gone'));
        deployRepo.updateStatus = updateStatus;
        await runInBackground(pipeline.execute({ ...testRequest, trigger: 'ui' }));
        expect(updateStatus).toHaveBeenCalledTimes(2);
      });
    });

    describe('the stacks of one push', () => {
      const plex = testRequest;
      const sonarr: DeployRequest = { ...testRequest, stack: 'sonarr' };
      const gitea: DeployRequest = { ...testRequest, stack: 'gitea', autoApproved: false };

      function trackQueue(): string[] {
        const order: string[] = [];
        const queue = new Map<string, DeployRequest>();
        deployRepo.enqueueDeploy = mock(async (request: DeployRequest) => { queue.set(request.stack, request); return true; });
        deployRepo.recordQueuedDeploy = mock(async ({ stack }: { stack: string }) => { order.push(`${stack} queued`); return 99; });
        deployRepo.dequeueDeploy = mock(async (stack: string) => {
          const request = queue.get(stack);
          queue.delete(stack);
          return request ? { request, queuedAt: new Date('2026-06-01') } : null;
        });
        deployRepo.insertDeployIfNoActive = mock(async ({ stack }: { stack: string }) => { order.push(`${stack} starts`); return 1; });
        return order;
      }

      it('shows the waiting stacks as queued before the first one starts, and then deploys them in turn', async () => {
        const order = trackQueue();
        await pipeline.executeInTurn([plex, sonarr]);
        expect(order).toEqual(['sonarr queued', 'plex starts', 'sonarr starts']);
      });

      it('does not let a stack that needs approval wait', async () => {
        const order = trackQueue();
        await pipeline.executeInTurn([plex, sonarr, gitea]);
        expect(order).toEqual(['sonarr queued', 'gitea starts', 'plex starts', 'sonarr starts']);
      });

      it('goes on with the next stack when one cannot start', async () => {
        const order = trackQueue();
        hostsRepo.findByName = mock().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(testHost);
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        await pipeline.executeInTurn([plex, sonarr]);
        errorSpy.mockRestore();
        expect(order).toEqual(['sonarr queued', 'sonarr starts']);
      });

      it('deploys a stack that could not be queued', async () => {
        const order = trackQueue();
        deployRepo.enqueueDeploy = mock().mockRejectedValue(new Error('db down'));
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        await pipeline.executeInTurn([plex, sonarr]);
        errorSpy.mockRestore();
        expect(order).toEqual(['sonarr starts', 'plex starts']);
      });

      it('leaves a stack to a newer push that is already queued', async () => {
        const order = trackQueue();
        deployRepo.enqueueDeploy = mock().mockResolvedValue(false);
        await pipeline.executeInTurn([plex, sonarr]);
        expect(order).toEqual(['plex starts']);
      });

      it('does not deploy a waiting stack that was removed from management or moved to another host', async () => {
        const order = trackQueue();
        stackRepoWriter.hasStackOnHost = mock().mockResolvedValue(false);
        await pipeline.executeInTurn([plex, sonarr]);
        expect(order).toEqual(['sonarr queued', 'plex starts']);
        expect(stackRepoWriter.hasStackOnHost).toHaveBeenCalledWith('sonarr', 'homeserver');
        expect(deployRepo.notifyStackChange).toHaveBeenLastCalledWith('sonarr', 'homeserver');
      });

      it('deploys a waiting stack when the repository cannot be read', async () => {
        const order = trackQueue();
        stackRepoWriter.hasStackOnHost = mock().mockRejectedValue(new Error('no repository'));
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        await pipeline.executeInTurn([plex, sonarr]);
        errorSpy.mockRestore();
        expect(order).toEqual(['sonarr queued', 'plex starts', 'sonarr starts']);
      });

      const fails = () => Promise.reject(new Error('agent gone'));
      const succeeds = () => Promise.resolve({ success: true, logs: '' });
      const newer: DeployRequest = { ...sonarr, commitSha: 'newer' };
      it.each([
        ['push that fails', fails, () => pipeline.executeInTurn([newer])],
        ['push that succeeds', succeeds, () => pipeline.executeInTurn([newer])],
        ['deploy by hand that fails', fails, () => runInBackground(pipeline.execute({ ...newer, trigger: 'ui' }))],
      ])('never deploys a waiting push after a newer %s', async (_name, sonarrAnswer, deployNewer) => {
        trackQueue();
        const started: string[] = [];
        const plexRuns = Promise.withResolvers<undefined>();
        const plexMayEnd = Promise.withResolvers<undefined>();
        agentClientFactory.mockReturnValue({
          deploy: async (payload: { stack: string }) => {
            started.push(payload.stack);
            if (payload.stack === 'sonarr') return await sonarrAnswer();
            plexRuns.resolve(undefined);
            await plexMayEnd.promise;
            return { success: true, logs: '' };
          },
        });
        const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
        const olderPush = pipeline.executeInTurn([plex, sonarr]);
        await plexRuns.promise;
        await deployNewer();
        plexMayEnd.resolve(undefined);
        await olderPush;
        errorSpy.mockRestore();
        expect(started).toEqual(['plex', 'sonarr']);
        expect(deployRepo.clearQueuedDeploy).toHaveBeenCalledWith('sonarr', 'homeserver');
      });

      it('never deploys a waiting push after a newer push back to the files that run', async () => {
        trackQueue();
        await deployRepo.enqueueDeploy({ ...sonarr, composeContent: 'services: {}' });
        deployRepo.getLatestSuccessful = mock().mockResolvedValue({
          ...defaultPendingRecord,
          stack: 'sonarr',
          status: 'succeeded',
          composeHash: computeHash(sonarr.composeContent),
          envHash: computeHash(sonarr.envContent),
        });
        await pipeline.executeInTurn([sonarr]);
        expect(await deployRepo.dequeueDeploy('sonarr', 'homeserver')).toBeNull();
        expect(deployRepo.clearQueuedDeploy).toHaveBeenCalledWith('sonarr', 'homeserver');
      });

      it('leaves the waiting push alone when a deploy by hand is refused', async () => {
        deployRepo.insertDeployIfNoActive = mock().mockResolvedValue(null);
        await pipeline.execute({ ...sonarr, trigger: 'ui' });
        expect(deployRepo.dequeueDeploy).not.toHaveBeenCalled();
      });

      it('reports no failure for a waiting stack that someone deployed by hand meanwhile', async () => {
        const order = trackQueue();
        deployRepo.getLatestSuccessful = mock(async (stack: string) =>
          stack === 'sonarr' ? { ...defaultPendingRecord, stack, status: 'succeeded' as const, commitSha: sonarr.commitSha } : null);
        await pipeline.executeInTurn([plex, sonarr]);
        expect(order).toEqual(['sonarr queued', 'plex starts']);
        expect(deployRepo.clearQueuedDeploy).toHaveBeenCalledWith('sonarr', 'homeserver');
        expect(deployRepo.notifyStackChange).toHaveBeenLastCalledWith('sonarr', 'homeserver');
      });
    });

    it('drains the queued push after a successful deploy', async () => {
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01') })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      // The queued request went through a full second pipeline run
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(2);
      const secondInsert = (deployRepo.insertDeployIfNoActive as ReturnType<typeof mock>).mock.calls[1] as [any];
      expect(secondInsert[0].commitSha).toBe('def456');
    });

    it('drains the queued push after a failed deploy', async () => {
      const failAgent = createMockAgentClient(false);
      agentClientFactory = mock().mockReturnValue(failAgent);
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01') })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(2);
    });

    it('drains the queued push when agent dispatch throws', async () => {
      agentClientFactory = mock().mockReturnValue({
        deploy: mock().mockRejectedValue(new Error('connection refused')),
        teardown: mock(),
        health: mock(),
      });
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01') })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(2);
    });

    it('re-enqueues a drained request with its original timestamp when it loses the insert race', async () => {
      const queuedAt = new Date('2026-06-01T00:00:00Z');
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        // First insert: original deploy proceeds. Second insert: the drained
        // request hits the active-deploy index (a concurrent push won the race).
        insertDeployIfNoActive: mock()
          .mockResolvedValueOnce(1)
          .mockResolvedValueOnce(null) as any,
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      // Original queuedAt is preserved so an even newer queued push cannot be replaced
      expect(deployRepo.enqueueDeploy).toHaveBeenCalledWith(queuedRequest, queuedAt);
    });

    it('discards a queued request that a newer commit already superseded', async () => {
      const queuedAt = new Date('2026-06-01T00:00:00Z');
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'old111' };
      const supersedingDeploy: DeployRecord = {
        ...defaultPendingRecord,
        id: 7,
        commitSha: 'new999',
        composeHash: 'other-compose-hash',
        envHash: 'other-env-hash',
        status: 'succeeded',
        createdAt: new Date('2026-06-01T00:05:00Z'),
      };
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue(supersedingDeploy) as any,
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      // The stale commit never reached a second pipeline run, so it cannot revert the stack
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(1);
      expect(deployRepo.clearQueuedDeploy).toHaveBeenCalledWith('plex', 'homeserver');
      expect(deployRepo.notifyStackChange).toHaveBeenLastCalledWith('plex', 'homeserver');
    });

    it('discards a queued request whose commit is already the deployed one', async () => {
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'abc123' };
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue({
          ...defaultPendingRecord,
          composeHash: 'other-compose-hash',
          envHash: 'other-env-hash',
          status: 'succeeded',
          createdAt: new Date('2020-01-01T00:00:00Z'),
        }) as any,
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01T00:00:00Z') })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(testRequest);
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(1);
      expect(deployRepo.clearQueuedDeploy).toHaveBeenCalled();
    });

    const SAME_FILES = { ...defaultPendingRecord, composeHash: computeHash(testRequest.composeContent), envHash: computeHash('') };

    it.each([
      ['another version is still deploying', 'in_progress'],
      ['a later deploy failed', 'failed'],
      ['a later deploy was cancelled', 'cancelled'],
    ] as const)('deploys a push back to the last successful files when %s', async (_when, status) => {
      deployRepo.getLatestSuccessful = mock().mockResolvedValue({ ...SAME_FILES, status: 'succeeded' });
      deployRepo.getLatestRun = mock().mockResolvedValue({ ...defaultPendingRecord, id: 43, composeHash: 'other', status });
      expect((await pipeline.execute(testRequest)).status).toBe('succeeded');
    });

    it('deploys a waiting push of the commit that succeeded before, when a later deploy was cancelled', async () => {
      const succeeded = { ...SAME_FILES, status: 'succeeded', createdAt: new Date('2026-05-01T00:00:00Z') };
      deployRepo.getLatestSuccessful = mock().mockResolvedValue(succeeded);
      deployRepo.getLatestRun = mock().mockResolvedValue({ ...defaultPendingRecord, id: 43, composeHash: 'other', status: 'cancelled' });
      deployRepo.dequeueDeploy = mock()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ request: testRequest, queuedAt: new Date('2026-06-01T00:00:00Z') })
        .mockResolvedValue(null);
      await pipeline.execute({ ...testRequest, commitSha: 'def456' });
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(2);
    });

    it('offers Cancel while the agent can stop the deploy, and tells open pages about each change', async () => {
      const seen: Array<CancelState | undefined> = [];
      const agent = createMockAgentClient();
      agent.deploy = mock((_payload: unknown, onEvent?: ComposeRunListener) => {
        onEvent?.({ event: 'start', data: { v: 1, runId: 'run-1', action: 'deploy', stack: 'plex' } });
        for (const [i, state] of (['possible', 'possible', 'replacing'] as const).entries()) {
          onEvent?.({ event: 'cancel', data: { seq: i + 1, state } });
          seen.push(runningDeploys.get(1)?.cancelState);
        }
        return Promise.resolve({ success: true, logs: '' });
      });
      agentClientFactory.mockReturnValue(agent);

      await pipeline.execute(testRequest);
      expect(seen).toEqual(['possible', 'possible', 'replacing']);
      const withoutOutcome = (deployRepo.notifyStackChange as ReturnType<typeof mock>).mock.calls.filter(([, , outcome]) => outcome === undefined);
      expect(withoutOutcome).toEqual([['plex', 'homeserver'], ['plex', 'homeserver']]);
      expect(runningDeploys.get(1)).toBeUndefined();
    });

    it('records a cancelled deploy as cancelled and starts the push that waited for it', async () => {
      const logs = cancelledDeployMessage();
      let runs = 0;
      const agent = createMockAgentClient();
      let firstDuringSecond: unknown = 'the second deploy did not start';
      agent.deploy = mock((_payload: unknown, onEvent?: ComposeRunListener) => {
        if (runs++ > 0) {
          firstDuringSecond = runningDeploys.get(1);
          return Promise.resolve({ success: true, logs: 'deployed ok' });
        }
        onEvent?.({ event: 'cancel', data: { seq: 1, state: 'possible' } });
        return Promise.resolve({ success: false, cancelled: true, logs });
      });
      agentClientFactory.mockReturnValue(agent);
      deployRepo.dequeueDeploy = mock()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ request: { ...testRequest, commitSha: 'def456' }, queuedAt: new Date() })
        .mockResolvedValue(null);

      expect((await pipeline.execute(testRequest)).status).toBe('cancelled');
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(1, 'cancelled', logs);
      expect(firstDuringSecond).toBeUndefined();
    });

    it('dispatches a queued request that predates the last successful deploy', async () => {
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue({
          ...defaultPendingRecord,
          commitSha: 'older000',
          composeHash: 'other-compose-hash',
          envHash: 'other-env-hash',
          status: 'succeeded',
          createdAt: new Date('2026-05-01T00:00:00Z'),
        }) as any,
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01T00:00:00Z') })
          .mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(testRequest);
      expect(deployRepo.insertDeployIfNoActive).toHaveBeenCalledTimes(2);
    });

    it('returns the deploy result even when the drained request throws', async () => {
      const queuedRequest: DeployRequest = { ...testRequest, commitSha: 'def456' };
      deployRepo = createMockDeployRepo({
        dequeueDeploy: mock()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ request: queuedRequest, queuedAt: new Date('2026-06-01') })
          .mockResolvedValue(null) as any,
      });
      // Host lookup succeeds for the original deploy, then throws for the
      // drained request so execute rejects inside drainQueue
      hostsRepo = {
        findByName: mock()
          .mockResolvedValueOnce(testHost)
          .mockRejectedValue(new Error('host lookup failed')),
      } as unknown as HostRepository;
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      expect(result.logs).toBe('deployed ok');
    });

    it('returns the deploy result even when queue drain fails', async () => {
      deployRepo = createMockDeployRepo({
        dequeueDeploy: mock().mockRejectedValue(new Error('db down')) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      expect(result.logs).toBe('deployed ok');
    });

    it('catches dispatch errors and records failure', async () => {
      agentClientFactory = mock().mockReturnValue({
        deploy: mock().mockRejectedValue(new Error('connection refused')),
        teardown: mock(),
        health: mock(),
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toBe('connection refused');
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(1, 'failed', 'connection refused');
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: 'deploy',
        trigger: 'git_push',
        message: 'connection refused',
      });
    });

    it('handles non-Error throw in dispatch', async () => {
      agentClientFactory = mock().mockReturnValue({
        deploy: mock().mockRejectedValue('string error'),
        teardown: mock(),
        health: mock(),
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toBe('string error');
    });

    it('continues and returns correct result when notifyStackChange rejects', async () => {
      deployRepo = createMockDeployRepo({
        notifyStackChange: mock().mockRejectedValue(new Error('pg notify failed')) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testRequest);
      expect(result.status).toBe('succeeded');
      expect(result.logs).toBe('deployed ok');
    });

    it('skips detectChanges and proceeds when trigger is manual_rollback', async () => {
      const rollbackRequest: DeployRequest = {
        ...testRequest,
        trigger: 'manual_rollback',
      };
      // getLatestSuccessful would reveal a matching previous deploy, but detectChanges
      // should never be called for manual_rollback triggers
      const { computeHash } = await import('@/lib/deploy/change-detection');
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue({
          id: 99,
          stack: 'plex',
          host: 'homeserver',
          commitSha: 'prev',
          composeHash: computeHash(testRequest.composeContent),
          envHash: computeHash(testRequest.envContent),
          status: 'succeeded' as const,
          trigger: 'git_push' as const,
          action: 'deploy' as const,
          forceRecreate: false,
          logs: null,
          createdAt: new Date(),
          startedAt: null,
          postSuccess: null,
        }) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await runInBackground(pipeline.execute(rollbackRequest));
      // Change detection is bypassed: deploy should proceed even though hashes match
      expect(result.status).toBe('succeeded');
      expect(deployRepo.getLatestSuccessful).not.toHaveBeenCalled();
    });
  });

  describe('update action', () => {
    const testUpdateRequest: DeployRequest = {
      stack: 'plex',
      host: 'homeserver',
      composeContent: 'version: "3"\nservices:\n  plex:\n    image: plexinc/pms-docker:latest',
      commitSha: 'abc123',
      envContent: '',
      action: 'update',
      trigger: 'ui',
      autoApproved: true,
    };

    it('skips change detection and always executes, even when a matching previous deploy exists', async () => {
      const { computeHash } = await import('@/lib/deploy/change-detection');
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue({
          id: 99,
          stack: 'plex',
          host: 'homeserver',
          commitSha: 'prev',
          composeHash: computeHash(testUpdateRequest.composeContent),
          envHash: computeHash(testUpdateRequest.envContent),
          status: 'succeeded' as const,
          trigger: 'ui' as const,
          action: 'update' as const,
          forceRecreate: false,
          logs: null,
          createdAt: new Date(),
          startedAt: null,
          postSuccess: null,
        }) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testUpdateRequest);
      expect(result.status).toBe('in_progress');
      expect(result.deployId).toBe(1);
      await drainDetached();
      expect(deployRepo.getLatestSuccessful).not.toHaveBeenCalled();
    });

    it('records composeHash/envHash computed exactly like the deploy path', async () => {
      const { computeHash } = await import('@/lib/deploy/change-detection');
      const result = await pipeline.execute(testUpdateRequest);
      expect(result.status).toBe('in_progress');

      const insertCall = (deployRepo.insertDeployIfNoActive as ReturnType<typeof mock>).mock.calls[0][0];
      expect(insertCall.composeHash).toBe(computeHash(testUpdateRequest.composeContent));
      expect(insertCall.envHash).toBe(computeHash(testUpdateRequest.envContent));
    });

    it('records composeHash/envHash against the resolved env content, not the raw env', async () => {
      const composeWithVars = 'services:\n  app:\n    environment:\n      - TOKEN=${API_TOKEN}';
      const requestWithVars = { ...testUpdateRequest, composeContent: composeWithVars };
      const resolver: SecretResolver = {
        resolve: mock().mockResolvedValue({ API_TOKEN: 'secret-value' }),
      };
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver: resolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const { computeHash } = await import('@/lib/deploy/change-detection');
      const result = await pipeline.execute(requestWithVars);
      expect(result.status).toBe('in_progress');

      const insertCall = (deployRepo.insertDeployIfNoActive as ReturnType<typeof mock>).mock.calls[0][0];
      expect(insertCall.composeHash).toBe(computeHash(composeWithVars));
      expect(insertCall.envHash).toBe(computeHash("API_TOKEN='secret-value'"));
    });

    it('resolves secrets before dispatching to the agent', async () => {
      const composeWithVars = 'services:\n  app:\n    environment:\n      - TOKEN=${API_TOKEN}';
      const requestWithVars = { ...testUpdateRequest, composeContent: composeWithVars };
      const resolver: SecretResolver = {
        resolve: mock().mockResolvedValue({ API_TOKEN: 'secret-value' }),
      };
      const mockAgent = createMockAgentClient(true);
      const capturedFactory = mock().mockReturnValue(mockAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory: capturedFactory,
        secretResolver: resolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(requestWithVars);
      await drainDetached();
      expect(resolver.resolve).toHaveBeenCalledWith('plex', ['API_TOKEN']);
      const updateCall = (mockAgent.update as ReturnType<typeof mock>).mock.calls[0][0];
      expect(updateCall.envContent).toContain("API_TOKEN='secret-value'");
    });

    it('dispatches agent.update with stack, composeContent, envContent (no forceRecreate)', async () => {
      const mockAgent = createMockAgentClient(true);
      agentClientFactory = mock().mockReturnValue(mockAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(testUpdateRequest);
      await drainDetached();
      expect(mockAgent.update).toHaveBeenCalledWith({
        stack: 'plex',
        composeContent: testUpdateRequest.composeContent,
        envContent: '',
        envFileCheck: { sentHashes: [], hasValues: false },
      }, expect.any(Function));
      expect(mockAgent.deploy).not.toHaveBeenCalled();
    });

    it.each(['deploy', 'update', 'teardown'] as const)('shows what a running %s reports until it has ended', async (action) => {
      const agent = createMockAgentClient();
      const seen: (string | null)[] = [];
      const stopWatching = liveDeploys.subscribe(({ phase }) => { seen.push(phase); }, 1);
      (agent[action] as ReturnType<typeof mock>).mockImplementation((...args: unknown[]) => {
        (args.at(-1) as ComposeRunListener)({ event: 'phase', data: { seq: 1, phase: 'up' } });
        return Promise.resolve({ success: true, logs: '' });
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo,
        hostsRepo,
        agentClientFactory: () => agent,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
      await pipeline.execute({ ...testUpdateRequest, action });
      await drainDetached();
      stopWatching();

      expect(seen).toEqual(['up']);
      const late = mock();
      liveDeploys.subscribe(late, 1)();
      expect(late).not.toHaveBeenCalled();
    });

    it('records forceRecreate:false on the deploy_history row', async () => {
      await pipeline.execute(testUpdateRequest);
      const insertCall = (deployRepo.insertDeployIfNoActive as ReturnType<typeof mock>).mock.calls[0][0];
      expect(insertCall.forceRecreate).toBe(false);
    });

    it('rejects when another deploy is active for the stack', async () => {
      deployRepo = createMockDeployRepo({
        insertDeployIfNoActive: mock().mockResolvedValue(null) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.execute(testUpdateRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('active deploy');
    });

    it('records failure when the agent update call fails', async () => {
      const failAgent = createMockAgentClient(false);
      agentClientFactory = mock().mockReturnValue(failAgent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(testUpdateRequest);
      await drainDetached();
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(1, 'failed', 'update failed');
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: 'update',
        trigger: 'ui',
        message: 'update failed',
      });
    });

    function useAgent(agent: AgentClient): void {
      agentClientFactory = mock().mockReturnValue(agent);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
    }

    async function loggedLines(): Promise<string[]> {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await pipeline.execute(testUpdateRequest);
        await drainDetached();
        return errorSpy.mock.calls.map((call) => String(call[0]));
      } finally {
        errorSpy.mockRestore();
      }
    }

    it('logs a failed compose run to the server log with its exit code and the end of its output', async () => {
      const longLog = `${'progress line\n'.repeat(500)}Error response from daemon: pull access denied`;
      useAgent({
        ...mockAgentMethods(false),
        update: mock().mockResolvedValue({ success: false, logs: longLog, exitCode: 137 }),
      } as unknown as AgentClient);

      const failure = (await loggedLines()).find((line) => line.startsWith('Deploy dispatch failed for stack "plex" on host "homeserver"'));

      expect(deployRepo.updateStatus).toHaveBeenCalledWith(1, 'failed', longLog);
      expect(failure).toContain('deploy 1, exit code 137');
      expect(failure).toEndWith('Error response from daemon: pull access denied"');
      expect(failure?.length).toBeLessThan(2500);
    });

    it('logs the output tail as one escaped line so container output cannot forge a log line', async () => {
      useAgent({
        ...mockAgentMethods(false),
        update: mock().mockResolvedValue({ success: false, logs: 'first\n[Pipeline] forged line\r\u0007', exitCode: 1 }),
      } as unknown as AgentClient);

      const failure = (await loggedLines()).find((line) => line.startsWith('Deploy dispatch failed'));

      expect(failure).toEndWith('"first\\n[Pipeline] forged line\\r\\u0007"');
      expect(['\r', '\n', '\u0007'].some((ch) => failure?.includes(ch))).toBe(false);
    });

    it('logs unknown when a failed compose run sent no exit code', async () => {
      useAgent(createMockAgentClient(false));

      expect((await loggedLines()).some((line) => line.includes('exit code unknown): "update failed"'))).toBe(true);
    });

    it('does not log a failure for a succeeded compose run', async () => {
      expect((await loggedLines()).some((line) => line.startsWith('Deploy dispatch failed'))).toBe(false);
    });

    it('records failure when the agent update call throws (e.g. 404 old-agent error)', async () => {
      agentClientFactory = mock().mockReturnValue({
        deploy: mock(),
        teardown: mock(),
        update: mock().mockRejectedValue(new Error('Agent on agent:9090 does not support image updates. Update the agent container and retry.')),
        health: mock(),
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      await pipeline.execute(testUpdateRequest);
      await drainDetached();
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(
        1,
        'failed',
        expect.stringContaining('does not support image updates'),
      );
    });
    it('fails the row immediately when the detached dispatch rejects outside its own error handling', async () => {
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
      spyOn(pipeline as unknown as { dispatch: () => Promise<void> }, 'dispatch').mockRejectedValue(
        new Error('unexpected crash'),
      );

      try {
        await pipeline.execute(testUpdateRequest);
        await drainDetached();
        expect(deployRepo.updateStatus).toHaveBeenCalledWith(
          1,
          'failed',
          expect.stringContaining('Background dispatch crashed'),
        );
        expect(deployRepo.notifyStackChange).toHaveBeenCalledWith(
          'plex',
          'homeserver',
          expect.objectContaining({ status: 'failed', deployId: 1 }),
        );
        expect(deployRepo.dequeueDeploy).toHaveBeenCalledWith('plex', 'homeserver');
      } finally {
        errSpy.mockRestore();
      }
    });

    it('schedules a post-update check after a successful update dispatch', async () => {
      const onUpdateSuccess = mock();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
        onUpdateSuccess,
      });

      await pipeline.execute(testUpdateRequest);
      await drainDetached();
      expect(onUpdateSuccess).toHaveBeenCalledTimes(1);
      expect(onUpdateSuccess).toHaveBeenCalledWith('plex', 'homeserver', expect.any(Number));
    });

    it('schedules no post-update check after a deploy or a teardown', async () => {
      const onUpdateSuccess = mock();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
        onUpdateSuccess,
      });

      await pipeline.execute({ ...testUpdateRequest, action: 'deploy' });
      await pipeline.execute({ ...testUpdateRequest, action: 'teardown' });
      await drainDetached();
      expect(onUpdateSuccess).not.toHaveBeenCalled();
    });

    it('keeps an update succeeded when its post-update check cannot be scheduled', async () => {
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      const onUpdateSuccess = mock(() => { throw new Error('no timer'); });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
        onUpdateSuccess,
      });

      try {
        await pipeline.execute(testUpdateRequest);
        await drainDetached();
        expect(onUpdateSuccess).toHaveBeenCalledTimes(1);
        expect(deployRepo.updateStatus).toHaveBeenLastCalledWith(1, 'succeeded', expect.any(String));
      } finally {
        errSpy.mockRestore();
      }
    });

    it('does not schedule a post-update check when the update fails', async () => {
      const onUpdateSuccess = mock();
      agentClientFactory = mock().mockReturnValue(createMockAgentClient(false));
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
        onUpdateSuccess,
      });

      await pipeline.execute(testUpdateRequest);
      await drainDetached();
      expect(onUpdateSuccess).not.toHaveBeenCalled();
    });

    it('does not schedule a post-update check for deploy actions', async () => {
      const onUpdateSuccess = mock();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
        onUpdateSuccess,
      });

      await pipeline.execute({ ...testUpdateRequest, action: 'deploy' });
      await drainDetached();
      expect(onUpdateSuccess).not.toHaveBeenCalled();
    });
  });

  describe('dispatch exhaustiveness', () => {
    it('throws for an unknown action reaching dispatch', async () => {
      const bogusRequest = { ...testRequest, action: 'bogus' } as unknown as DeployRequest;
      const result = await pipeline.execute(bogusRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('Unknown deploy action');
    });
  });

  describe('postSuccess hook', () => {
    it('invokes removeStackFromManifest after a successful teardown', async () => {
      const writer = createMockStackRepoWriter();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: writer,
        runDetached: detachCollector(),
      });

      const teardownRequest: DeployRequest = {
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        action: 'teardown',
        trigger: 'ui',
        autoApproved: true,
        postSuccess: 'removeFromManifest',
      };

      const result = await runInBackground(pipeline.execute(teardownRequest));
      expect(result.status).toBe('succeeded');
      expect(writer.removeStackFromManifest).toHaveBeenCalledTimes(1);
      expect(writer.removeStackFromManifest).toHaveBeenCalledWith('plex');
      expect(deployRepo.clearPostSuccess).toHaveBeenCalledWith(1);
    });

    it('still reports success when the finished removal cannot be marked as done', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      deployRepo = createMockDeployRepo({ clearPostSuccess: () => Promise.reject(new Error('connection lost')) });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo,
        hostsRepo,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
      const result = await runInBackground(pipeline.execute({
        stack: 'plex', host: 'homeserver', commitSha: 'abc123', action: 'teardown', trigger: 'ui', autoApproved: true, postSuccess: 'removeFromManifest',
      }));
      expect(errorSpy).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
      expect(result.status).toBe('succeeded');
    });

    it('invokes removeStackFromManifest on the no_change path', async () => {
      // Previous deploy hashes match the request, so deploy becomes no_change.
      const { computeHash } = await import('@/lib/deploy/change-detection');
      const composeContent = 'version: "3"\nservices:\n  plex:\n    image: plexinc/pms-docker';
      deployRepo = createMockDeployRepo({
        getLatestSuccessful: mock().mockResolvedValue({
          id: 99,
          stack: 'plex',
          host: 'homeserver',
          commitSha: 'prev',
          composeHash: computeHash(composeContent),
          envHash: computeHash(''),
          status: 'succeeded' as const,
          trigger: 'git_push' as const,
          action: 'deploy' as const,
          forceRecreate: false,
          logs: null,
          createdAt: new Date(),
          startedAt: null,
          postSuccess: null,
        }) as any,
      });
      const writer = createMockStackRepoWriter();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: writer,
        runDetached: detachCollector(),
      });

      const req: DeployRequest = {
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        composeContent,
        envContent: '',
        action: 'deploy',
        trigger: 'git_push',
        autoApproved: true,
        postSuccess: 'removeFromManifest',
      };

      const result = await pipeline.execute(req);
      expect(result.status).toBe('no_change');
      expect(writer.removeStackFromManifest).toHaveBeenCalledTimes(1);
      expect(deployRepo.clearPostSuccess).toHaveBeenCalledWith(1);
    });

    it('does not claim that nothing changed when the repository goes missing after the teardown', async () => {
      const refusal = new TaggedServerError('stacks_repository_missing', STACKS_ACTION_REFUSED_MESSAGE);
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo,
        hostsRepo: hostsRepo,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: { ...stackRepoWriter, removeStackFromManifest: () => Promise.reject(refusal) },
        runDetached: detachCollector(),
      });

      const result = await runInBackground(pipeline.execute({
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        action: 'teardown',
        trigger: 'ui',
        autoApproved: true,
        postSuccess: 'removeFromManifest',
      }));

      expect(result).toMatchObject({ status: 'failed', logs: `Teardown succeeded but manifest delete failed: ${STACKS_REPOSITORY_MISSING_MESSAGE}` });
    });

    it('returns failed and records status when manifest delete throws', async () => {
      const writer = {
        removeStackFromManifest: mock().mockRejectedValue(new Error('git corrupted')),
      } as StackRepoWriter & { removeStackFromManifest: ReturnType<typeof mock> };
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: writer,
        runDetached: detachCollector(),
      });

      const teardownRequest: DeployRequest = {
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        action: 'teardown',
        trigger: 'ui',
        autoApproved: true,
        postSuccess: 'removeFromManifest',
      };

      const result = await runInBackground(pipeline.execute(teardownRequest));
      expect(result.status).toBe('failed');
      expect(result.logs).toBe('Teardown succeeded but manifest delete failed: git corrupted');
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(
        1,
        'failed',
        expect.stringContaining('manifest delete failed'),
      );
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 1,
        status: 'failed',
        action: 'teardown',
        trigger: 'ui',
        message: 'git corrupted',
      });
    });

    it('does NOT invoke removeStackFromManifest when deploy fails', async () => {
      const failAgent = createMockAgentClient(false);
      agentClientFactory = mock().mockReturnValue(failAgent);
      const writer = createMockStackRepoWriter();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: writer,
        runDetached: detachCollector(),
      });

      const teardownRequest: DeployRequest = {
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        action: 'teardown',
        trigger: 'ui',
        autoApproved: true,
        postSuccess: 'removeFromManifest',
      };

      const result = await runInBackground(pipeline.execute(teardownRequest));
      expect(result.status).toBe('failed');
      expect(writer.removeStackFromManifest).not.toHaveBeenCalled();
    });

    it('does NOT invoke removeStackFromManifest when postSuccess is absent', async () => {
      const writer = createMockStackRepoWriter();
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: writer,
        runDetached: detachCollector(),
      });

      const teardownRequest: DeployRequest = {
        stack: 'plex',
        host: 'homeserver',
        commitSha: 'abc123',
        action: 'teardown',
        trigger: 'ui',
        autoApproved: true,
      };

      const result = await runInBackground(pipeline.execute(teardownRequest));
      expect(result.status).toBe('succeeded');
      expect(writer.removeStackFromManifest).not.toHaveBeenCalled();
    });
  });

  describe('resumePending', () => {
    it('marks deploy as in_progress and dispatches to agent', async () => {
      const result = await runInBackground(pipeline.resumePending(42, testHost, testRequest));

      expect(result.status).toBe('succeeded');
      expect(deployRepo.claimPending).toHaveBeenCalledWith(42);
      expect(agentClientFactory).toHaveBeenCalled();
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 42,
        status: 'in_progress',
        action: 'deploy',
        trigger: 'git_push',
      });
    });

    it('rejects resume when claimPending returns false (already claimed or not found)', async () => {
      deployRepo = createMockDeployRepo({
        claimPending: mock().mockResolvedValue(false) as any,
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.resumePending(42, testHost, testRequest);
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('not in pending state');
      expect(deployRepo.updateStatus).not.toHaveBeenCalled();
    });

    it('handles secret resolution failure during resume', async () => {
      const failResolver: SecretResolver = {
        resolve: mock().mockRejectedValue(new Error('vault unreachable')),
      };
      const composeWithVars = 'services:\n  app:\n    environment:\n      - TOKEN=${API_TOKEN}';
      const requestWithVars = { ...testRequest, composeContent: composeWithVars };
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver: failResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await pipeline.resumePending(42, testHost, requestWithVars);
      await drainDetached();
      expect(result.status).toBe('failed');
      expect(result.logs).toContain('Secret resolution failed');
      expect(deployRepo.updateStatus).toHaveBeenCalledWith(42, 'failed', expect.stringContaining('vault unreachable'));
      expect(deployRepo.notifyStackChange).toHaveBeenCalledWith('plex', 'homeserver', {
        deployId: 42,
        status: 'failed',
        action: 'deploy',
        trigger: 'git_push',
        message: expect.stringContaining('vault unreachable'),
      });
      expect(deployRepo.dequeueDeploy).toHaveBeenCalledWith('plex', 'homeserver');
    });

    it('records failure when agent dispatch fails during resume', async () => {
      agentClientFactory = mock().mockReturnValue({
        deploy: mock().mockRejectedValue(new Error('agent down')),
        teardown: mock(),
        health: mock(),
      });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo: deployRepo as unknown as DeployRepository,
        hostsRepo: hostsRepo as unknown as HostRepository,
        agentClientFactory,
        secretResolver,
        tokenResolver: async () => async () => 'mock-jwt',
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });

      const result = await runInBackground(pipeline.resumePending(42, testHost, testRequest));
      expect(result.status).toBe('failed');
      expect(result.logs).toBe('agent down');
    });
  });

  describe('bounded logs', () => {
    const MARKER = /\[\.\.\. \d+ lines? \(\d+\.\d KiB\) omitted \.\.\.\]/;

    function noisyLog(lineCount: number): string {
      return `${Array.from({ length: lineCount }, (_, i) => `${String(i).padStart(7, '0')} ${'x'.repeat(91)}`).join('\n')}\nError response from daemon: pull access denied`;
    }

    function useAgentResult(method: 'deploy' | 'teardown' | 'update', result: { success: boolean; logs: string }): void {
      agentClientFactory = mock().mockReturnValue({ ...mockAgentMethods(true), [method]: mock().mockResolvedValue(result) });
      pipeline = new DeployPipeline({
        hostAnswers: async () => true,
        deployRepo,
        hostsRepo,
        agentClientFactory,
        secretResolver,
        tokenResolver: () => Promise.resolve(() => Promise.resolve('mock-jwt')),
        stackRepoWriter: createMockStackRepoWriter(),
        runDetached: detachCollector(),
      });
    }

    function lastRecordedLogs(): string {
      const calls = (deployRepo.updateStatus as ReturnType<typeof mock>).mock.calls;
      return calls.at(-1)?.[2] as string;
    }

    it('stores and returns output of exactly 256 KiB unchanged', async () => {
      const text = `${'a'.repeat(99)}\n`.repeat(2621);
      const exact = `${text}${'b'.repeat(256 * 1024 - text.length)}`;
      expect(Buffer.byteLength(exact)).toBe(256 * 1024);
      useAgentResult('deploy', { success: true, logs: exact });

      const result = await pipeline.execute(testRequest);

      expect(lastRecordedLogs()).toBe(exact);
      expect(result.logs).toBe(exact);
    });

    it('bounds output one byte over 256 KiB and marks the omission', async () => {
      const text = `${'a'.repeat(99)}\n`.repeat(2621);
      const over = `${text}${'b'.repeat(256 * 1024 - text.length + 1)}`;
      useAgentResult('deploy', { success: true, logs: over });

      const result = await pipeline.execute(testRequest);

      expect(lastRecordedLogs()).toMatch(MARKER);
      expect(Buffer.byteLength(lastRecordedLogs())).toBeLessThanOrEqual(256 * 1024);
      expect(result.logs).toBe(lastRecordedLogs());
    });

    it('returns the browser exactly what a failed deploy stored, keeping the last line', async () => {
      const raw = noisyLog(4000);
      useAgentResult('deploy', { success: false, logs: raw });
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);

      const result = await pipeline.execute(testRequest);

      expect(result.status).toBe('failed');
      expect(lastRecordedLogs()).toMatch(MARKER);
      expect(result.logs).toBe(lastRecordedLogs());
      expect(result.logs.endsWith('Error response from daemon: pull access denied')).toBe(true);
      expect(result.logs.startsWith('0000000 ')).toBe(true);
      errorSpy.mockRestore();
    });

    it('bounds a teardown run and a rollback run the same way', async () => {
      const raw = noisyLog(4000);
      useAgentResult('teardown', { success: true, logs: raw });
      const teardown = await runInBackground(pipeline.execute({ ...testRequest, action: 'teardown', trigger: 'ui' }));
      expect(teardown.logs).toMatch(MARKER);
      expect(teardown.logs).toBe(lastRecordedLogs());

      useAgentResult('deploy', { success: true, logs: raw });
      const rollback = await runInBackground(pipeline.execute({ ...testRequest, trigger: 'manual_rollback' }));
      expect(rollback.logs).toMatch(MARKER);
      expect(rollback.logs).toBe(lastRecordedLogs());
    });

    it('bounds a background image update before recording it', async () => {
      useAgentResult('update', { success: true, logs: noisyLog(4000) });

      await pipeline.execute({ ...testRequest, action: 'update', trigger: 'ui' });
      await drainDetached();

      expect(lastRecordedLogs()).toMatch(MARKER);
      expect(Buffer.byteLength(lastRecordedLogs())).toBeLessThanOrEqual(256 * 1024);
    });

    it('stores and returns teardown, rollback and image update output within 256 KiB unchanged', async () => {
      const within = `${`${'w'.repeat(99)}\n`.repeat(2000)}last line`;
      expect(Buffer.byteLength(within)).toBeLessThan(256 * 1024);

      useAgentResult('teardown', { success: true, logs: within });
      const teardown = await runInBackground(pipeline.execute({ ...testRequest, action: 'teardown', trigger: 'ui' }));
      expect(lastRecordedLogs()).toBe(within);
      expect(teardown.logs).toBe(within);

      useAgentResult('deploy', { success: true, logs: within });
      const rollback = await runInBackground(pipeline.execute({ ...testRequest, trigger: 'manual_rollback' }));
      expect(lastRecordedLogs()).toBe(within);
      expect(rollback.logs).toBe(within);

      useAgentResult('update', { success: true, logs: within });
      await pipeline.execute({ ...testRequest, action: 'update', trigger: 'ui' });
      await drainDetached();
      expect(lastRecordedLogs()).toBe(within);
    });

    it('stores output with unsafe characters sanitized', async () => {
      useAgentResult('deploy', { success: true, logs: '\u001b[32mStarted\u001b[0m\n\u202eevil\u0007\n' });

      const result = await pipeline.execute(testRequest);

      expect(lastRecordedLogs()).toBe('Started\nevil\n');
      expect(result.logs).toBe('Started\nevil\n');
    });

    it('leaves the stack-status message and the server log tail on the raw agent output', async () => {
      const raw = `${noisyLog(4000)}\u001b[31m`;
      useAgentResult('deploy', { success: false, logs: raw });
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);

      await pipeline.execute(testRequest);

      const notify = (deployRepo as unknown as { notifyStackChange: ReturnType<typeof mock> }).notifyStackChange;
      expect(notify).toHaveBeenCalledWith('plex', 'homeserver', expect.objectContaining({ status: 'failed', message: raw }));
      const logged = errorSpy.mock.calls.map((call) => String(call[0])).find((line) => line.startsWith('Deploy dispatch failed'));
      expect(logged).toContain(JSON.stringify(raw.slice(-2000)));
      errorSpy.mockRestore();
    });
  });
});
