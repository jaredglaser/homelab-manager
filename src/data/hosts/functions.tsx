import { createServerFn } from '@tanstack/react-start';
import type { HostListItem } from '@/lib/hosts/host-utils';
import { missingAgentKeypairError } from '@/lib/errors/agent-messages';
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory';
import { removeHostSchema, checkHostHealthSchema, createPendingHostSchema, updateHostSchema, getHostPublicJwkSchema, rotateHostKeypairSchema, rotateHostTlsSchema, updateAgentSchema } from '@/data/hosts/schemas';
import { authMiddleware } from '@/middleware/auth-middleware';
import { roleMiddleware } from '@/lib/auth/role-middleware';
import {
  createCheckHealth, handleCheckHostHealth, handleRemoveHost,
  handleUpdateHost, handleCreatePendingHost, handleUpdateAgent, handleListAgentsInventorySnapshot, handleGetHostPublicJwk, handleRotateHostKeypair, handleRotateHostTls,
  type HostOperationResult, type UpdateAgentResult, type HostHandlerDeps, type RotateHostTlsDeps,
} from '@/data/hosts/handlers';

export type { HostListItem, HostOperationResult, HealthCheckResult, UpdateAgentResult, RotateHostTlsResult } from '@/data/hosts/handlers';
export type { AgentInventoryEntry, AgentInventoryStatus } from '@/lib/hosts/agent-inventory';

async function loadDeps(): Promise<HostHandlerDeps> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const dbConfig = loadDatabaseConfig();
  const dbClient = await databaseConnectionManager.getClient(dbConfig);
  return { repo: new HostRepository(dbClient.getPool()) };
}

async function loadKeypairsRepo(): Promise<import('@/lib/database/repositories/agent-keypairs-repository').AgentKeypairsRepository> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { AgentKeypairsRepository } = await import('@/lib/database/repositories/agent-keypairs-repository');
  const { loadMasterKeyring } = await import('@/lib/crypto/master-key');
  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  const keyring = await loadMasterKeyring();
  return new AgentKeypairsRepository(dbClient.getPool(), keyring);
}

async function loadTlsCertsRepo(): Promise<import('@/lib/database/repositories/agent-tls-certificates-repository').AgentTlsCertificatesRepository> {
  const { databaseConnectionManager } = await import('@/lib/clients/database-client');
  const { loadDatabaseConfig } = await import('@/lib/config/database-config');
  const { AgentTlsCertificatesRepository } = await import('@/lib/database/repositories/agent-tls-certificates-repository');
  const dbClient = await databaseConnectionManager.getClient(loadDatabaseConfig());
  return new AgentTlsCertificatesRepository(dbClient.getPool());
}

function hostSigner(keypairs: import('@/lib/database/repositories/agent-keypairs-repository').AgentKeypairsRepository) {
  return async (hostName: string): Promise<() => Promise<string>> => {
    const { signAgentJwt } = await import('@/lib/crypto/agent-jwt');
    const privateKey = await keypairs.getPrivateKeyForHost(hostName);
    if (!privateKey) throw missingAgentKeypairError(hostName);
    return () => signAgentJwt(privateKey, hostName);
  };
}

/**
 * checkHealth for read-only probes. The keypair repo needs a master key a deployment
 * may not have, so an unusable keyring degrades to liveness instead of throwing.
 */
async function buildProbeCheckHealth() {
  const tlsCerts = await loadTlsCertsRepo();
  const readCert = (hostName: string) => tlsCerts.getCertForHost(hostName);
  try {
    return createCheckHealth(readCert, hostSigner(await loadKeypairsRepo()));
  } catch (err) {
    console.info(
      '[hosts] Agent keypairs unavailable, probing liveness without version detail:',
      err instanceof Error ? err.message : err,
    );
    return createCheckHealth(readCert);
  }
}

function makeKeypairsDep(
  keypairs: import('@/lib/database/repositories/agent-keypairs-repository').AgentKeypairsRepository,
) {
  return {
    createForHost: (name: string) => keypairs.createForHost(name).then((r) => ({ publicJwk: r.publicJwk })),
    deleteForHost: (name: string) => keypairs.deleteForHost(name),
    getPublicJwkForHost: (name: string) => keypairs.getPublicJwkForHost(name),
    getOrCreateForHost: (name: string) => keypairs.getOrCreateForHost(name),
  };
}

/** Pinned cert lets an https rotation enroll over its existing TLS channel. */
function makeProvisionTls(
  keypairs: import('@/lib/database/repositories/agent-keypairs-repository').AgentKeypairsRepository,
  tlsCerts: import('@/lib/database/repositories/agent-tls-certificates-repository').AgentTlsCertificatesRepository,
): RotateHostTlsDeps['provisionTls'] {
  return async (hostName, agentUrl, options) => {
    const { provisionHostTls } = await import('@/lib/services/agent-provisioning-service');
    const { checkAgentHealth } = await import('@/lib/services/agent-health-service');
    const { signAgentJwt, signAgentPayload } = await import('@/lib/crypto/agent-jwt');
    const privateKey = await keypairs.getPrivateKeyForHost(hostName);
    if (!privateKey) throw missingAgentKeypairError(hostName);
    const caCertPem = await tlsCerts.getCertForHost(hostName);
    return provisionHostTls(hostName, agentUrl, {
      getSigner: () => signAgentJwt(privateKey, hostName),
      signEnrollmentPayload: (payload) => signAgentPayload(privateKey, payload),
      allowPlaintextEnrollment: options.allowPlaintextEnrollment,
      storeCert: (name, certPem) => tlsCerts.createForHost(name, certPem),
      checkHealth: (url, probeHostName, pin) =>
        checkAgentHealth(url, undefined, fetch, () => signAgentJwt(privateKey, probeHostName), pin),
      caCertPem,
    });
  };
}

export const createPendingHost = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(createPendingHostSchema)
  .handler(async ({ data }): Promise<{ host: HostListItem; publicJwk: import('jose').JWK }> => {
    const baseDeps = await loadDeps();
    const keypairs = await loadKeypairsRepo();
    return handleCreatePendingHost({
      ...baseDeps,
      keypairs: makeKeypairsDep(keypairs),
    }, data);
  });

export const removeHost = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(removeHostSchema)
  .handler(async ({ data }): Promise<{ success: boolean }> => {
    const baseDeps = await loadDeps();
    return handleRemoveHost({
      ...baseDeps,
      keypairs: {
        deleteForHost: async (name) => {
          try {
            const keypairs = await loadKeypairsRepo();
            await keypairs.deleteForHost(name);
          } catch {
            // best-effort: keypair cleanup is non-fatal for host removal
          }
        },
      },
    }, data);
  });

/**
 * Agents inventory: every registered agent (id, name, status, version, detail)
 * from the stored snapshot the worker's sweep persists. Zero network I/O: this
 * never probes agents, so request latency is flat and client count cannot
 * fan out probes. Live data arrives over the `agent-inventory` WebSocket topic, which
 * pushes a fresh snapshot after each worker sweep. This server function
 * is the initial data source for the Hosts page.
 */
export const listAgentsInventory = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator', 'viewer')])
  .handler(async (): Promise<AgentInventoryEntry[]> => {
    const deps = await loadDeps();
    return handleListAgentsInventorySnapshot(deps);
  });

export const checkHostHealth = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin', 'operator')])
  .validator(checkHostHealthSchema)
  .handler(async ({ data }): Promise<HostOperationResult> => {
    const baseDeps = await loadDeps();
    return handleCheckHostHealth({ ...baseDeps, checkHealth: await buildProbeCheckHealth() }, data);
  });

export const updateHost = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(updateHostSchema)
  .handler(async ({ data }): Promise<HostListItem> => {
    const deps = await loadDeps();
    return handleUpdateHost({ ...deps, checkHealth: await buildProbeCheckHealth() }, data);
  });

export const getHostPublicJwk = createServerFn({ method: 'GET' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(getHostPublicJwkSchema)
  .handler(async ({ data }): Promise<{ publicJwk: import('jose').JWK; fingerprint: string | null }> => {
    const baseDeps = await loadDeps();
    const keypairs = await loadKeypairsRepo();
    const tlsCerts = await loadTlsCertsRepo();
    return handleGetHostPublicJwk(
      { ...baseDeps, keypairs: makeKeypairsDep(keypairs), getPinnedCert: (name) => tlsCerts.getCertForHost(name) },
      data,
    );
  });

export const rotateHostKeypair = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(rotateHostKeypairSchema)
  .handler(async ({ data }): Promise<{ hostId: number; publicJwk: import('jose').JWK }> => {
    const baseDeps = await loadDeps();
    const keypairs = await loadKeypairsRepo();
    return handleRotateHostKeypair({ ...baseDeps, keypairs: makeKeypairsDep(keypairs) }, data);
  });

export const rotateHostTls = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(rotateHostTlsSchema)
  .handler(async ({ data }): Promise<import('@/data/hosts/handlers').RotateHostTlsResult> => {
    const baseDeps = await loadDeps();
    const keypairs = await loadKeypairsRepo();
    const tlsCerts = await loadTlsCertsRepo();
    return handleRotateHostTls({
      ...baseDeps,
      checkHealth: await buildProbeCheckHealth(),
      provisionTls: makeProvisionTls(keypairs, tlsCerts),
    }, data);
  });

export const updateAgent = createServerFn({ method: 'POST' })
  .middleware([authMiddleware, roleMiddleware('admin')])
  .validator(updateAgentSchema)
  .handler(async ({ data }): Promise<UpdateAgentResult> => {
    const baseDeps = await loadDeps();
    const keypairs = await loadKeypairsRepo();
    const tlsCerts = await loadTlsCertsRepo();
    const getSigner = hostSigner(keypairs);
    const getCaCert = (hostName: string) => tlsCerts.getCertForHost(hostName);
    return handleUpdateAgent({ ...baseDeps, getSigner, checkHealth: createCheckHealth(getCaCert, getSigner), getCaCert }, data);
  });

