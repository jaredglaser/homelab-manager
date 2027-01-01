import { useMemo } from 'react';
import type { Notice } from '@/components/ui/minimizable-notices';
import { latestSampleRows } from '@/lib/utils/zfs-hierarchy-builder';
import { compareZfsStates, poolProblemMessage, zfsDeviceState } from '@/lib/zfs/device-state';
import type { ZFSStatsRow } from '@/types/zfs';

/**
 * One notice for each pool that is not online, the worst first.
 * `undecided` covers the pools of each host in the list without a row on screen, such as one whose last data still loads, and all pools until the list is there.
 */
export function useZfsPoolNotices(latestByEntity: Map<string, ZFSStatsRow>, nodes: readonly { name: string }[] | undefined): { notices: Notice[]; undecided: string[] } {
  const notices = useMemo(
    () =>
      latestSampleRows(latestByEntity.values())
        .flatMap((row) => {
          const state = row.entity_type === 'pool' ? zfsDeviceState(row.state) : null;
          const title = state && poolProblemMessage(row.pool, row.host, state);
          return title ? [{ state, problem: `${row.host}/${row.entity}`, title }] : [];
        })
        .sort((a, b) => compareZfsStates(a.state, b.state) || a.problem.localeCompare(b.problem))
        .map(({ state, problem, title }): Notice => ({
          problem,
          title,
          severity: state.tone === 'error' ? 'error' : 'warning',
          shortTitle: state.label,
        })),
    [latestByEntity],
  );
  const undecided = useMemo(() => {
    if (!nodes) return [''];
    const hostsWithRows = new Set([...latestByEntity.values()].map((row) => row.host));
    return nodes.filter(({ name }) => !hostsWithRows.has(name)).map(({ name }) => `${name}/`);
  }, [latestByEntity, nodes]);
  return { notices, undecided };
}
