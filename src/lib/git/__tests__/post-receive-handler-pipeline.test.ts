import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { generateKeyPair } from 'jose';
import { getTestTmpDir } from '@/lib/test/tmp-dir';
import { initBareRepo, commitFiles } from '@/lib/git/repo';
import { queueChangedStacks } from '@/lib/git/post-receive-handler';

// Pre-load all infrastructure modules that createDeployPipeline dynamically
// imports. Because dynamic `await import()` returns the same cached module
// instance as a static import, spies attached at the static import sites
// intercept the dynamic-import calls inside createDeployPipeline, giving
// finer per-test control than mock.module() would.
import { databaseConnectionManager } from '@/lib/clients/database-client';
import { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import { HostRepository } from '@/lib/database/repositories/host-repository';
import { AgentClient } from '@/lib/clients/agent-client';
import { AgentKeypairsRepository } from '@/lib/database/repositories/agent-keypairs-repository';
import { StackSecretsRepository } from '@/lib/database/repositories/stack-secrets-repository';
import { createDeployPipeline } from '@/lib/deploy/pipeline-factory';
import * as masterKey from '@/lib/crypto/master-key';
import * as agentHealth from '@/lib/services/agent-health-service';
import { AgentTlsCertificatesRepository } from '@/lib/database/repositories/agent-tls-certificates-repository';
import { hostNotAnsweringMessage } from '@/lib/errors/agent-messages';
import type { ManagedHost, DeployRequest } from '@/lib/deploy/types';

// Helpers

async function makeFakeKeyring(): Promise<masterKey.MasterKeyring> {
  const key = await crypto.subtle.importKey(
    'raw',
    Buffer.alloc(32, 7),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { activeKid: 'v1', keys: new Map([['v1', key]]) };
}

const MANIFEST_WITH_PLEX = 'stacks:\n  plex:\n    host: homeserver\n    autoDeploy: true\n';

const TEST_HOST: ManagedHost = {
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

async function buildPlexChangeCommits(repoPath: string): Promise<{ sha1: string; sha2: string }> {
  const sha1 = await commitFiles(repoPath, () => ({
    files: [
      { path: 'manifest.yaml', content: MANIFEST_WITH_PLEX },
      { path: 'plex/docker-compose.yml', content: 'v1' },
    ],
    message: 'initial',
    author: { name: 'test', email: 'test@test.com' },
  }));
  const sha2 = await commitFiles(repoPath, () => ({
    files: [{ path: 'plex/docker-compose.yml', content: 'v2' }],
    message: 'update plex',
    author: { name: 'test', email: 'test@test.com' },
  }));
  return { sha1, sha2 };
}


describe('a git push with the real deploy pipeline', () => {
  let testDir: string;
  let repoPath: string;
  let infoSpy: ReturnType<typeof spyOn>;
  let errorSpy: ReturnType<typeof spyOn>;
  let getClientSpy: ReturnType<typeof spyOn>;

  let startQueuedDeploySpy: Mock<DeployRepository['startQueuedDeploy']>;
  let enqueueDeploySpy: Mock<DeployRepository['enqueueDeploy']>;
  let getLatestSuccessfulSpy: ReturnType<typeof spyOn>;
  let getLatestRunSpy: Mock<DeployRepository['getLatestRun']>;
  let updateStatusSpy: ReturnType<typeof spyOn>;
  let recordSentEnvSpy: Mock<DeployRepository['recordSentEnv']>;
  let getSentEnvHashesSpy: Mock<DeployRepository['getSentEnvHashes']>;
  let getQueuedDeploySpy: Mock<DeployRepository['getQueuedDeploy']>;
  let notifyStackChangeSpy: ReturnType<typeof spyOn>;
  let findByNameSpy: ReturnType<typeof spyOn>;
  let agentDeploySpy: ReturnType<typeof spyOn>;
  let getPrivateKeyForHostSpy: ReturnType<typeof spyOn>;
  let loadMasterKeyringSpy: ReturnType<typeof spyOn>;
  let getCertForHostSpy: Mock<AgentTlsCertificatesRepository['getCertForHost']>;
  let hostAnswersSpy: Mock<typeof agentHealth.hostAnswers>;

  const mockPool = {};
  const mockDbClient = { getPool: () => mockPool };

  async function push(oldHead: string, newHead: string): Promise<void> {
    const queued = await queueChangedStacks(repoPath, oldHead, newHead, new DeployRepository(mockPool as never));
    await (await createDeployPipeline()).pipeline.startWaiting(queued);
  }

  beforeEach(async () => {
    testDir = mkdtempSync(join(getTestTmpDir(), 'git-handler-pipeline-'));
    repoPath = join(testDir, 'test.git');
    await initBareRepo(repoPath);
    infoSpy = spyOn(console, 'info').mockImplementation(() => {});
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    // loadMasterKeyring reads MASTER_KEY/MASTER_KEY_FILE from the environment.
    // Spy on it so tests run without those env vars and without touching the FS.
    loadMasterKeyringSpy = spyOn(masterKey, 'loadMasterKeyring').mockResolvedValue(
      await makeFakeKeyring(),
    );

    // Database connection: return a mock client with an empty pool object
    getClientSpy = spyOn(databaseConnectionManager, 'getClient').mockResolvedValue(
      mockDbClient as never,
    );

    // Spy on repository prototype methods: applies to all instances created by createDeployPipeline
    let waiting: DeployRequest | null = null;
    enqueueDeploySpy = spyOn(DeployRepository.prototype, 'enqueueDeploy').mockImplementation((request) => {
      waiting = request;
      return Promise.resolve(true);
    });
    startQueuedDeploySpy = spyOn(DeployRepository.prototype, 'startQueuedDeploy').mockImplementation(() => {
      waiting = null;
      return Promise.resolve(42);
    });
    getLatestSuccessfulSpy = spyOn(
      DeployRepository.prototype,
      'getLatestSuccessful',
    ).mockResolvedValue(null as never);
    getLatestRunSpy = spyOn(DeployRepository.prototype, 'getLatestRun').mockResolvedValue(null);
    recordSentEnvSpy = spyOn(DeployRepository.prototype, 'recordSentEnv').mockResolvedValue(undefined);
    getSentEnvHashesSpy = spyOn(DeployRepository.prototype, 'getSentEnvHashes').mockResolvedValue([]);
    updateStatusSpy = spyOn(
      DeployRepository.prototype,
      'updateStatus',
    ).mockResolvedValue(undefined as never);
    getQueuedDeploySpy = spyOn(DeployRepository.prototype, 'getQueuedDeploy').mockImplementation(() =>
      Promise.resolve(waiting && { request: waiting, deployId: 41 }));
    notifyStackChangeSpy = spyOn(
      DeployRepository.prototype,
      'notifyStackChange',
    ).mockResolvedValue(undefined as never);
    findByNameSpy = spyOn(
      HostRepository.prototype,
      'findByName',
    ).mockResolvedValue(TEST_HOST as never);

    // The mockImplementation calls this.signer() so the JWT signing path actually runs,
    // while avoiding a real HTTP call to the agent.
    agentDeploySpy = spyOn(AgentClient.prototype, 'deploy').mockImplementation(
      async function (this: { signer: () => Promise<string> }) {
        await this.signer();
        return { success: true, logs: 'deployed ok' } as never;
      },
    );

    getCertForHostSpy = spyOn(AgentTlsCertificatesRepository.prototype, 'getCertForHost').mockResolvedValue('pinned certificate');
    hostAnswersSpy = spyOn(agentHealth, 'hostAnswers').mockResolvedValue(true);

    // Real Ed25519 key so signAgentJwt can produce a valid JWT inside the signer closure.
    getPrivateKeyForHostSpy = spyOn(
      AgentKeypairsRepository.prototype,
      'getPrivateKeyForHost',
    ).mockImplementation(async () => {
      const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
      return privateKey as CryptoKey;
    });
  });

  afterEach(() => {
    infoSpy.mockRestore();
    errorSpy.mockRestore();
    loadMasterKeyringSpy.mockRestore();
    getClientSpy.mockRestore();
    startQueuedDeploySpy.mockRestore();
    enqueueDeploySpy.mockRestore();
    getLatestSuccessfulSpy.mockRestore();
    getLatestRunSpy.mockRestore();
    updateStatusSpy.mockRestore();
    recordSentEnvSpy.mockRestore();
    getSentEnvHashesSpy.mockRestore();
    getQueuedDeploySpy.mockRestore();
    notifyStackChangeSpy.mockRestore();
    findByNameSpy.mockRestore();
    agentDeploySpy.mockRestore();
    getPrivateKeyForHostSpy.mockRestore();
    getCertForHostSpy.mockRestore();
    hostAnswersSpy.mockRestore();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('sends nothing to a host that does not answer at its own address and certificate', async () => {
    hostAnswersSpy.mockResolvedValue(false);
    const { sha1, sha2 } = await buildPlexChangeCommits(repoPath);

    await push(sha1, sha2);

    expect(hostAnswersSpy).toHaveBeenCalledWith(TEST_HOST.agentUrl, 'pinned certificate');
    expect(agentDeploySpy).not.toHaveBeenCalled();
    expect(updateStatusSpy).toHaveBeenLastCalledWith(42, 'failed', hostNotAnsweringMessage(TEST_HOST.name));
  });

  it('executes the pipeline and logs success result', async () => {
    const { sha1, sha2 } = await buildPlexChangeCommits(repoPath);

    await push(sha1, sha2);

    expect(startQueuedDeploySpy).toHaveBeenCalledTimes(1);
    // Keypair was resolved and JWT was signed
    expect(getPrivateKeyForHostSpy).toHaveBeenCalledWith('homeserver');
    expect(agentDeploySpy).toHaveBeenCalled();
    // Result was logged as succeeded
    expect(infoSpy).toHaveBeenCalledWith(`[Pipeline] Push deploy of "plex" on "homeserver" (commit ${sha2}): succeeded`);
  });

  it('resolves agent keypair for token resolution and completes deploy', async () => {
    const { sha1, sha2 } = await buildPlexChangeCommits(repoPath);

    await push(sha1, sha2);

    // tokenResolver resolved the keypair
    expect(getPrivateKeyForHostSpy).toHaveBeenCalledWith('homeserver');
    // fetch was called, meaning the pipeline wired up the signer and AgentClient sent the request
    expect(agentDeploySpy).toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(`[Pipeline] Push deploy of "plex" on "homeserver" (commit ${sha2}): succeeded`);
  });

  it('secretResolver.resolve fetches secrets via StackSecretsRepository when variables are present', async () => {
    const getSecretSpy = spyOn(StackSecretsRepository.prototype, 'get').mockImplementation(
      async (_stack: string, key: string) => (key === 'API_TOKEN' ? 'secret-value' : null),
    );

    try {
      const sha1 = await commitFiles(repoPath, () => ({
        files: [
          { path: 'manifest.yaml', content: MANIFEST_WITH_PLEX },
          {
            path: 'plex/docker-compose.yml',
            content: 'services:\n  plex:\n    environment:\n      - TOKEN=${API_TOKEN}\n',
          },
        ],
        message: 'initial',
        author: { name: 'test', email: 'test@test.com' },
      }));
      const sha2 = await commitFiles(repoPath, () => ({
        files: [
          {
            path: 'plex/docker-compose.yml',
            content:
              'services:\n  plex:\n    environment:\n      - TOKEN=${API_TOKEN}\n    image: plex:v2\n',
          },
        ],
        message: 'update plex',
        author: { name: 'test', email: 'test@test.com' },
      }));

      await push(sha1, sha2);

      // secretResolver.resolve was called with the extracted variable names
      expect(getSecretSpy).toHaveBeenCalledWith('plex', 'API_TOKEN');
      // Agent deploy received env content with the resolved secret substituted
      expect(agentDeploySpy).toHaveBeenCalledWith(
        expect.objectContaining({ envContent: expect.stringContaining("API_TOKEN='secret-value'") }),
        expect.any(Function),
      );
    } finally {
      getSecretSpy.mockRestore();
    }
  });

  it('tokenResolver throws when no keypair stored for host', async () => {
    // getPrivateKeyForHost returns null → tokenResolver throws "No agent keypair found".
    // pipeline.dispatch() catches the error and returns { status: 'failed' }.
    // The pipeline logs console.info with the result (not a thrown error).
    getPrivateKeyForHostSpy.mockResolvedValue(null as never);

    const { sha1, sha2 } = await buildPlexChangeCommits(repoPath);

    await push(sha1, sha2);

    // Deploy result was logged (failed status, not an exception)
    expect(infoSpy).toHaveBeenCalledWith(`[Pipeline] Push deploy of "plex" on "homeserver" (commit ${sha2}): failed`);
  });

  it('secretResolver.resolve returns empty record when repo has no stored secrets', async () => {
    // StackSecretsRepository.get returns null for all variables (nothing stored).
    // secretResolver.resolve filters out null values and returns {}.
    const getSecretSpy = spyOn(StackSecretsRepository.prototype, 'get').mockResolvedValue(null);

    try {
      const sha1 = await commitFiles(repoPath, () => ({
        files: [
          { path: 'manifest.yaml', content: MANIFEST_WITH_PLEX },
          {
            path: 'plex/docker-compose.yml',
            content: 'services:\n  plex:\n    environment:\n      - TOKEN=${API_TOKEN}\n',
          },
        ],
        message: 'initial',
        author: { name: 'test', email: 'test@test.com' },
      }));
      const sha2 = await commitFiles(repoPath, () => ({
        files: [
          {
            path: 'plex/docker-compose.yml',
            content:
              'services:\n  plex:\n    environment:\n      - TOKEN=${API_TOKEN}\n    image: plex:v2\n',
          },
        ],
        message: 'update plex',
        author: { name: 'test', email: 'test@test.com' },
      }));

      await push(sha1, sha2);

      // Pipeline ran (resolve was called with variables but returned {} because repo had nothing)
      expect(startQueuedDeploySpy).toHaveBeenCalledTimes(1);
      expect(getSecretSpy).toHaveBeenCalledWith('plex', 'API_TOKEN');
    } finally {
      getSecretSpy.mockRestore();
    }
  });
});
