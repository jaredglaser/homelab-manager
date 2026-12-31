import type { DeployPipeline, StackRepoWriter } from '@/lib/deploy/pipeline';
import { missingAgentKeypairError } from '@/lib/errors/agent-messages';
import type { DeployRepository } from '@/lib/database/repositories/deploy-repository';
import { StackSecretsResolver } from '@/lib/deploy/secret-resolver';

export interface DeployPipelineBundle {
  pipeline: DeployPipeline;
  deployRepo: DeployRepository;
  stackRepoWriter: StackRepoWriter;
}

/**
 * Creates a fully-wired DeployPipeline and DeployRepository from the
 * current environment configuration.
 *
 * Uses dynamic imports for all server-only modules to prevent them from
 * leaking into the client bundle.
 *
 * The `deployRepo` is exposed separately because some call sites (e.g.
 * post-receive-handler) need to insert failed deploy records independently
 * before the pipeline has had a chance to run.
 */
export async function createDeployPipeline(): Promise<DeployPipelineBundle> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { DeployRepository } = await import('@/lib/database/repositories/deploy-repository');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const { AgentClient } = await import('@/lib/clients/agent-client');
  const { AgentTlsCertificatesRepository } = await import('@/lib/database/repositories/agent-tls-certificates-repository');
  const { DeployPipeline } = await import('@/lib/deploy/pipeline');
  const { StackSecretsRepository } = await import('@/lib/database/repositories/stack-secrets-repository');
  const { AgentKeypairsRepository } = await import('@/lib/database/repositories/agent-keypairs-repository');
  const { hostAnswers } = await import('@/lib/services/agent-health-service');
  const { signAgentJwt } = await import('@/lib/crypto/agent-jwt');
  const { loadMasterKeyring } = await import('@/lib/crypto/master-key');

  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  const pool = dbClient.getPool();

  const keyring = await loadMasterKeyring();
  const stackSecrets = new StackSecretsRepository(pool, keyring);
  const agentKeypairs = new AgentKeypairsRepository(pool, keyring);
  const tlsCerts = new AgentTlsCertificatesRepository(pool);

  // DeployRepository and HostRepository are lightweight pool wrappers.
  // The pool itself is cached by databaseConnectionManager, so per-call allocation
  // is negligible, so no singleton is needed here.
  const deployRepo = new DeployRepository(pool);

  const { createStackRepoWriter } = await import('@/lib/deploy/stack-repo-writer');
  const stackRepoWriter = createStackRepoWriter();
  const { postUpdateWatcher } = await import('@/lib/image-updates/post-update-watcher');

  async function getCertForHost(hostName: string): Promise<string | null> {
    try {
      return await tlsCerts.getCertForHost(hostName);
    } catch (err) {
      console.error(`[DeployPipeline] TLS cert lookup failed for ${hostName}:`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  const pipeline = new DeployPipeline({
    deployRepo,
    hostsRepo: new HostRepository(pool),
    agentClientFactory: async (url, signer, hostName) => {
      const caCertPem = hostName ? await getCertForHost(hostName) : null;
      return new AgentClient({ agentUrl: url, signer, caCertPem });
    },
    hostAnswers: async (host) => await hostAnswers(host.agentUrl, await getCertForHost(host.name)),
    stackRepoWriter,
    secretResolver: new StackSecretsResolver(stackSecrets),
    onUpdateSuccess: (stack, host, completedAt) => postUpdateWatcher.arm(stack, host, completedAt),
    tokenResolver: async (host) => {
      const privateKey = await agentKeypairs.getPrivateKeyForHost(host.name);
      if (!privateKey) {
        throw missingAgentKeypairError(host.name);
      }
      return () => signAgentJwt(privateKey, host.name);
    },
  });

  return { pipeline, deployRepo, stackRepoWriter };
}
