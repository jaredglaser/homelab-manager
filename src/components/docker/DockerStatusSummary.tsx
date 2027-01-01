import { useMemo } from 'react';
import { StateIndicator } from '@/components/docker/ContainerStateChip';
import StatusCounts, { type StatusCount } from '@/components/StatusCounts';
import { bucketContainerState } from '@/lib/utils/docker-hierarchy-builder';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';

interface DockerStatusSummaryProps {
  inventory: Map<string, DockerInventorySnapshotContainer>;
}

export default function DockerStatusSummary({ inventory }: Readonly<DockerStatusSummaryProps>) {
  const counts = useMemo(() => {
    const states = { running: 0, stopped: 0, restarting: 0, paused: 0, other: 0 };
    const hosts = new Set<string>();
    for (const row of inventory.values()) {
      hosts.add(row.host);
      const bucket = bucketContainerState(row.state);
      states[bucket]++;
    }
    return { ...states, hostCount: hosts.size };
  }, [inventory]);

  const states: StatusCount[] = [
    { label: 'running', count: counts.running, dot: <StateIndicator state="running" /> },
    { label: 'stopped', count: counts.stopped, dot: <StateIndicator state="exited" /> },
    { label: 'restarting', count: counts.restarting, dot: <StateIndicator state="restarting" /> },
    { label: 'paused', count: counts.paused, dot: <StateIndicator state="paused" /> },
    { label: 'other', count: counts.other, dot: <StateIndicator state="unknown" /> },
    { label: 'hosts', count: counts.hostCount },
  ];

  return <StatusCounts counts={states.filter(({ label, count }) => count > 0 || label === 'running')} />;
}
