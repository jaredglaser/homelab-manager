import type { DatabaseClient } from '@/lib/clients/database-client';
import { serverEnv } from '@/lib/config/env';
import type { ProxmoxStateRepository } from '@/lib/database/repositories/proxmox-state-repository';

const OWN_MACHINE_NAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * The fetch for every agent request of the worker. Inside the worker's container, an agent saved as localhost is not at
 * localhost, so the request goes to WORKER_LOCALHOST_AGENT instead. The certificate is still checked for the saved name,
 * because that is the name it was made for.
 */
export function workerFetch(url: string, init?: BunFetchRequestInit): Promise<Response> {
  const agentName = serverEnv.WORKER_LOCALHOST_AGENT;
  const target = URL.parse(url);
  const savedName = target?.hostname.replace(/^\[(.+)\]$/, '$1');
  if (!agentName || !target || !savedName || !OWN_MACHINE_NAMES.has(savedName)) return fetch(url, init);

  target.hostname = agentName;
  if (target.protocol !== 'https:') return fetch(target.href, init);
  // After a redirect, fetch would still check for the saved name, and so accept this certificate from another server.
  return fetch(target.href, { ...init, redirect: 'manual', tls: { ...init?.tls, serverName: savedName } });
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
