import type { DatabaseClient } from '@/lib/clients/database-client';
import { serverEnv } from '@/lib/config/env';
import type { ProxmoxStateRepository } from '@/lib/database/repositories/proxmox-state-repository';

/**
 * Rewrite localhost agent URLs so the worker container can reach agents
 * on the same Docker network. Uses WORKER_LOCALHOST_AGENT env var as the
 * Docker-internal hostname (e.g. "hlm-agent"). Remote agent URLs
 * (e.g. 192.168.1.50:9090) pass through unchanged.
 */
export function resolveAgentUrl(url: string): string {
  const dockerHost = serverEnv.WORKER_LOCALHOST_AGENT;
  if (!dockerHost) return url;
  return url.replace(/:\/\/(\[?::1\]?|localhost|127\.0\.0\.1):/, `://${dockerHost}:`);
}

export interface DatabaseStartupDeps {
  db: DatabaseClient;
  stateStore: Pick<ProxmoxStateRepository, 'removeOrphans'>;
  runMigrations: (db: DatabaseClient) => Promise<void>;
}

/** The state table is created by the migrations, so the sweep of state left by removed connections cannot go first. */
export async function migrateThenClearOrphanStates(deps: DatabaseStartupDeps): Promise<void> {
  await deps.runMigrations(deps.db);
  try {
    await deps.stateStore.removeOrphans();
  } catch (err) {
    console.error('[Worker] Failed to clear the state of removed Proxmox connections:', err instanceof Error ? err.message : err);
  }
}
