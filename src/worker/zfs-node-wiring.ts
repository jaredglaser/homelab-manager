import type { DatabaseClient } from '@/lib/clients/database-client';
import type { MasterKeyring } from '@/lib/crypto/master-key';
import type { ConnectListener } from '@/lib/database/pg-listener';
import { timeLimitedPool } from '@/lib/database/query-time-limit';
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
  deps: { transport?: ZfsSshTransport; connectListener?: ConnectListener } = {},
): Promise<ZfsNodeManager> {
  const pool = timeLimitedPool(db.getPool());
  const nodes = new ZfsNodeRepository(pool, keyring);
  const stats = new StatsRepository(pool);
  const transport = deps.transport ?? createSsh2Transport();
  const manager = stack.use(
    new ZfsNodeManager(
      signal,
      () => nodes.listCollectable(),
      (node, controller) => new ZfsNodeCollector(node, { transport, states: nodes, insertRows: (rows) => stats.insertZFSStats(rows) }, controller),
    ),
  );
  const listener = stack.use(new HostsListener((payload) => manager.reconcile(payload?.name), signal, ZFS_NODES_NOTIFY_CHANNEL, deps.connectListener));
  await listener.startAndReconcile();
  return manager;
}
