import { useMemo } from 'react';
import { StateDot } from '@/components/docker/ContainerStateChip';
import StatusCounts, { type StatusCount } from '@/components/StatusCounts';
import { CONTAINER_STATES } from '@/lib/docker/container-state';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';

interface DockerStatusSummaryProps {
  inventory: Map<string, DockerInventorySnapshotContainer>;
}

export default function DockerStatusSummary({ inventory }: Readonly<DockerStatusSummaryProps>) {
  const counts = useMemo(() => {
    const byLabel = new Map<string, StatusCount>();
    for (const state of Object.values(CONTAINER_STATES)) {
      byLabel.set(state.label, { label: state.label, count: 0, dot: <StateDot state={state} /> });
    }
    const hosts = new Set<string>();
    for (const { host, state } of inventory.values()) {
      hosts.add(host);
      byLabel.get(CONTAINER_STATES[state].label)!.count++;
    }
    return [...byLabel.values(), { label: 'hosts', count: hosts.size }];
  }, [inventory]);

  return <StatusCounts counts={counts.filter(({ label, count }) => count > 0 || label === 'running')} />;
}
