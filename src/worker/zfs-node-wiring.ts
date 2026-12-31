import type { DatabaseClient } from '@/lib/clients/database-client';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import type { ListenerConnection } from '@/lib/database/pg-listener';
import { StatsRepository } from '@/lib/database/repositories/stats-repository';
import { ZFS_NODES_NOTIFY_CHANNEL, ZfsNodeRepository } from '@/lib/database/repositories/zfs-node-repository';
import { createSsh2Transport, type ZfsSshTransport } from '@/lib/zfs/ssh-transport';
import { ZfsNodeCollector } from '@/worker/collectors/zfs-node-collector';
import { HostsListener } from '@/worker/hosts-listener';
import { ZfsNodeManager } from '@/worker/zfs-node-manager';

export async function startZfsNodeCollection(
  db: DatabaseClient,
  keyring: MasterKeyring,
  signal: AbortSignal,
  stack: AsyncDisposableStack,
  deps: { transport?: ZfsSshTransport; connectListener?: () => Promise<ListenerConnection> } = {},
): Promise<ZfsNodeManager> {
  const nodes = new ZfsNodeRepository(db.getPool(), keyring);
  const stats = new StatsRepository(db.getPool());
  const transport = deps.transport ?? createSsh2Transport();
  const manager = stack.use(
    new ZfsNodeManager(
      signal,
      () => nodes.listCollectable(),
      (node, controller) => new ZfsNodeCollector(node, { transport, states: nodes, insertRows: (rows) => stats.insertZFSStats(rows) }, controller),
    ),
  );
  const listener = stack.use(new HostsListener((payload) => manager.reconcile(payload?.name), signal, ZFS_NODES_NOTIFY_CHANNEL, deps.connectListener));
  await listener.start();
  await manager.reconcile().catch((err: unknown) => {
    console.error('[Worker] Initial ZFS node reconcile failed, trying again:', err instanceof Error ? err.message : err);
    listener.requestResync();
  });
  return manager;
}
