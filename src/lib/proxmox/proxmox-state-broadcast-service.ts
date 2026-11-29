import type { ProxmoxCollectorStateView } from '@/types/proxmox';
import { PROXMOX_STATE_NOTIFY_CHANNEL } from '@/lib/database/repositories/proxmox-state-repository';
import { PROXMOX_CONNECTIONS_NOTIFY_CHANNEL } from '@/lib/database/repositories/proxmox-connection-repository';
import {
  SnapshotBroadcaster,
  connectServerListener,
  getServerPool,
  type SnapshotBroadcasterDeps,
} from '@/lib/database/snapshot-broadcaster';

export interface ProxmoxStateSnapshot {
  connections: ProxmoxCollectorStateView[];
}

export type ProxmoxStateBroadcastServiceDeps = SnapshotBroadcasterDeps<ProxmoxStateSnapshot>;

async function loadProxmoxStateSnapshot(): Promise<ProxmoxStateSnapshot> {
  const { ProxmoxStateRepository } = await import('@/lib/database/repositories/proxmox-state-repository');
  const repo = new ProxmoxStateRepository(await getServerPool());
  const connections = await repo.list();
  return {
    connections: connections.map(({ connectionId, host, port, state, lastSuccessAt, updatedAt }) => (
      { connectionId, host, port, state, lastSuccessAt, updatedAt }
    )),
  };
}

export class ProxmoxStateBroadcastService extends SnapshotBroadcaster<ProxmoxStateSnapshot> {
  constructor(deps: ProxmoxStateBroadcastServiceDeps) {
    super({
      name: 'ProxmoxStateBroadcastService',
      // A connection saved while the worker is down must still replace "not set up" on the page.
      channels: [PROXMOX_STATE_NOTIFY_CHANNEL, PROXMOX_CONNECTIONS_NOTIFY_CHANNEL],
      ...deps,
    });
  }
}

export const proxmoxStateBroadcastService = new ProxmoxStateBroadcastService({
  connect: connectServerListener,
  loadSnapshot: loadProxmoxStateSnapshot,
});
