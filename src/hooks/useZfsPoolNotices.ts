import { useMemo, useState } from 'react';
import type { Notice } from '@/components/ui/minimizable-notices';
import { latestSampleRows } from '@/lib/utils/zfs-hierarchy-builder';
import { compareZfsStates, poolProblemMessage, zfsDeviceState } from '@/lib/zfs/device-state';
import type { ZFSStatsRow } from '@/types/zfs';

/**
 * One notice for each pool that is not online, the worst first. Undefined while the page can't tell yet.
 * Without the pools of every host, a minimized problem would count as solved and open again once its pool loads.
 */
export function useZfsPoolNotices(latestByEntity: Map<string, ZFSStatsRow>, isLoading: boolean): Notice[] | undefined {
  const [hasLoaded, setHasLoaded] = useState(false);
  if (!hasLoaded && !isLoading) setHasLoaded(true);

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
  return hasLoaded && latestByEntity.size > 0 ? notices : undefined;
}
