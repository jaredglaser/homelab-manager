import { useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { latestSampleRows } from '@/lib/utils/zfs-hierarchy-builder';
import { compareZfsStates, poolProblemMessage, zfsDeviceState } from '@/lib/zfs/device-state';
import type { ZFSStatsRow } from '@/types/zfs';

/** One banner for each pool that is not online, the worst first. */
export default function ZFSPoolAlerts({ latestByEntity }: Readonly<{ latestByEntity: Map<string, ZFSStatsRow> }>) {
  const problems = useMemo(
    () =>
      latestSampleRows(latestByEntity.values())
        .flatMap((row) => {
          const state = row.entity_type === 'pool' ? zfsDeviceState(row.state) : null;
          const message = state && poolProblemMessage(row.pool, row.host, state);
          return message ? [{ id: `${row.host}/${row.entity}`, state, message }] : [];
        })
        .sort((a, b) => compareZfsStates(a.state, b.state) || a.id.localeCompare(b.id)),
    [latestByEntity],
  );

  if (problems.length === 0) return null;
  return (
    <div
      role="region"
      aria-label="Pool problems"
      tabIndex={0}
      className="flex flex-col gap-2 py-2 shrink-0 max-h-[30dvh] overflow-y-auto"
      data-testid="zfs-pool-alerts"
    >
      {problems.map(({ id, state, message }) => (
        <Alert key={id} variant={state.tone === 'error' ? 'error' : 'warning'} className="shrink-0">
          <AlertTriangle />
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ))}
    </div>
  );
}
