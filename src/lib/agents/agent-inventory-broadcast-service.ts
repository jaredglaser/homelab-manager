import { AGENT_INVENTORY_NOTIFY_CHANNEL, buildAgentInventorySnapshot } from '@/lib/hosts/agent-inventory';
import type { AgentInventorySnapshot } from '@/lib/hosts/agent-inventory';
import { HOSTS_NOTIFY_CHANNEL } from '@/lib/database/repositories/host-repository';
import {
  SnapshotBroadcaster,
  connectServerListener,
  getServerPool,
  type SnapshotBroadcasterDeps,
} from '@/lib/database/snapshot-broadcaster';

export type AgentInventoryBroadcastServiceDeps = SnapshotBroadcasterDeps<AgentInventorySnapshot>;

async function loadAgentInventorySnapshot(): Promise<AgentInventorySnapshot> {
  const { HostRepository } = await import('@/lib/database/repositories/host-repository');
  const repo = new HostRepository(await getServerPool());
  return buildAgentInventorySnapshot(await repo.findAll());
}

/**
 * Fans the agent inventory out to browsers, reloaded from managed_hosts on each sweep ('agent_inventory_change')
 * and host mutation ('managed_hosts_change'). Probing happens only in the worker, so subscriber count never scales probes.
 */
export class AgentInventoryBroadcastService extends SnapshotBroadcaster<AgentInventorySnapshot> {
  constructor(deps: AgentInventoryBroadcastServiceDeps) {
    super({
      name: 'AgentInventoryBroadcastService',
      channels: [AGENT_INVENTORY_NOTIFY_CHANNEL, HOSTS_NOTIFY_CHANNEL],
      ...deps,
    });
  }
}

export const agentInventoryBroadcastService = new AgentInventoryBroadcastService({
  connect: connectServerListener,
  loadSnapshot: loadAgentInventorySnapshot,
});
