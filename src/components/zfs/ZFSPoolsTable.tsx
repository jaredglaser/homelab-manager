import { useCallback, useMemo } from 'react';
import type { ColumnDef, ExpandedState } from '@tanstack/react-table';
import type { DataTableFeatures } from '@/components/ui/datatable/tableFeatures';
import { StaleDataAlert } from '@/components/ui/datatable/StaleDataAlert';
import { DataTable, type MetricGroup } from '@/components/ui/datatable/DataTable';
import { metricColumn, nameColumn } from '@/components/ui/datatable/columns';
import { EMPTY_CELL } from '@/components/ui/table';
import type { ZFSStatsRow, ZFSHostHierarchy, ZFSHostStats } from '@/types/zfs';
import { buildZFSHostHierarchy } from '@/lib/utils/zfs-hierarchy-builder';
import { formatBytesParts, formatAsPercentParts } from '@/formatters/metrics';
import { useGeneralSettings, useZfsSettings } from '@/hooks/useSettings';
import ZFSEntityCell from '@/components/zfs/ZFSEntityCell';
import PoolSubTable from '@/components/zfs/subtables/PoolSubTable';
import { buildHostRow } from '@/components/zfs/utils/zfs-row-builders';
import type { ZfsDeviceState } from '@/lib/zfs/device-state';
import { Spinner } from '@/components/ui/spinner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { CommandText } from '@/components/shared/CommandText';

/** Flattened row model for the DataTable tree structure */
export interface ZFSTableRow {
  type: 'host' | 'pool' | 'group' | 'vdev' | 'disk';
  id: string;
  name: string;
  indent: number;
  /** Metric data */
  capacityAlloc?: number;
  capacityFree?: number;
  readOpsPerSec?: number;
  writeOpsPerSec?: number;
  readBytesPerSec?: number;
  writeBytesPerSec?: number;
  utilizationPercent?: number;
  /** Display helpers */
  badge?: { label: string; tooltip?: string };
  /** On a host row, the worst state of its pools, and only when one of them is not online. */
  state?: ZfsDeviceState | null;
  /** Shown in the host's panel, above its pools. */
  notice?: string;
  /** The host's rows are its last data, not a live sample. */
  old?: boolean;
  canExpand: boolean;
  /** Counts needed for auto-expand logic */
  totalHosts?: number;
  totalPools?: number;
  /** Tree children */
  children?: ZFSTableRow[];
}

const METRIC_GROUPS: MetricGroup[] = [
  { label: 'Capacity', columnIds: ['capacity'] },
  { label: 'Ops', columnIds: ['readOps', 'writeOps'] },
  { label: 'Throughput', columnIds: ['readBytes', 'writeBytes', 'utilization'] },
];

/** Cell renderer for ZFS entity names, extracted to satisfy component-definition rules */
function ZFSNameCell({ row }: Readonly<{ row: { original: ZFSTableRow; getIsExpanded: () => boolean } }>) {
  const data = row.original;
  return (
    <ZFSEntityCell
      name={data.name}
      entityType={data.type}
      indent={0}
      isExpanded={row.getIsExpanded()}
      canExpand={data.canExpand}
      badge={data.badge}
      state={data.state}
    />
  );
}

interface ZFSPoolsTableProps {
  latestByEntity: Map<string, ZFSStatsRow>;
  hasData: boolean;
  isConnected: boolean;
  error: Error | null;
  isStale: boolean;
  /** Notices by node name, for nodes whose collection is not running normally. */
  nodeNotices?: ReadonlyMap<string, string>;
  oldHosts?: ReadonlySet<string>;
}

const NO_NOTICES: ReadonlyMap<string, string> = new Map();
const NO_HOSTS: ReadonlySet<string> = new Set();

const rowClassName = (row: ZFSTableRow) => {
  if (row.type !== 'host') return '';
  return row.old ? 'bg-level1! *:opacity-60' : 'bg-level1!';
};

function emptyHost(hostName: string): ZFSHostStats {
  return {
    hostName,
    aggregated: { capacityAlloc: 0, capacityFree: 0, readOpsPerSec: null, writeOpsPerSec: null, readBytesPerSec: null, writeBytesPerSec: null, poolCount: 0 },
    pools: new Map(),
  };
}

export default function ZFSPoolsTable({
  latestByEntity,
  hasData,
  isConnected,
  error,
  isStale,
  nodeNotices = NO_NOTICES,
  oldHosts = NO_HOSTS,
}: Readonly<ZFSPoolsTableProps>) {
  const {
    isZfsHostExpanded,
    toggleZfsHostExpanded,
    isPoolExpanded,
    togglePoolExpanded,
    isVdevExpanded,
    toggleVdevExpanded,
    zfs,
  } = useZfsSettings();
  const { general } = useGeneralSettings();

  const hostHierarchy = useMemo<ZFSHostHierarchy>(() => {
    const rows = Array.from(latestByEntity.values());
    return buildZFSHostHierarchy(rows);
  }, [latestByEntity]);

  /** Convert the ZFS hierarchy Maps into a flat host array for DataTable */
  const tableData = useMemo<ZFSTableRow[]>(() => {
    const hosts = new Map(hostHierarchy);
    for (const name of nodeNotices.keys()) {
      if (!hosts.has(name)) hosts.set(name, emptyHost(name));
    }
    const totalHosts = hosts.size;
    const sortedHosts = Array.from(hosts.values()).sort((a, b) =>
      a.hostName.localeCompare(b.hostName),
    );

    return sortedHosts.map((host) => buildHostRow(host, totalHosts, nodeNotices.get(host.hostName), oldHosts.has(host.hostName)));
  }, [hostHierarchy, nodeNotices, oldHosts]);

  /** Host-level expansion state only */
  const expandedState = useMemo<ExpandedState>(() => {
    const state: Record<string, boolean> = {};
    for (const hostRow of tableData) {
      if (hostRow.type === 'host' && hostRow.totalHosts != null) {
        state[hostRow.id] = hostRow.notice !== undefined || isZfsHostExpanded(hostRow.name, hostRow.totalHosts);
      }
    }
    return state;
  }, [tableData, isZfsHostExpanded]);

  const handleExpandedChange = useCallback(
    (newExpanded: ExpandedState) => {
      if (typeof newExpanded === 'boolean') return;
      const currentExpanded = expandedState as Record<string, boolean>;
      for (const [id, value] of Object.entries(newExpanded)) {
        if (value !== (currentExpanded[id] ?? false) && id.startsWith('host:')) {
          toggleZfsHostExpanded(id.slice(5));
        }
      }
      for (const id of Object.keys(currentExpanded)) {
        if (currentExpanded[id] && !(id in newExpanded) && id.startsWith('host:')) {
          toggleZfsHostExpanded(id.slice(5));
        }
      }
    },
    [expandedState, toggleZfsHostExpanded],
  );

  const columns = useMemo<ColumnDef<DataTableFeatures, ZFSTableRow, unknown>[]>(
    () => [
      nameColumn<ZFSTableRow>({
        getLabel: (row) => row.name,
        size: 300,
        cell: ZFSNameCell,
      }),
      metricColumn<ZFSTableRow>({
        id: 'capacity',
        header: 'Capacity',
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const alloc = row.capacityAlloc ?? 0;
          const free = row.capacityFree ?? 0;
          const total = alloc + free;
          if (total <= 0) return { value: EMPTY_CELL, unit: '' };
          return formatBytesParts(total, false);
        },
      }),
      metricColumn<ZFSTableRow>({
        id: 'readOps',
        header: 'Read Ops/s',
        minSizeNarrow: 96,
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const v = row.readOpsPerSec;
          if (v == null) return { value: EMPTY_CELL, unit: '' };
          return { value: v.toFixed(0), unit: 'ops/s' };
        },
      }),
      metricColumn<ZFSTableRow>({
        id: 'writeOps',
        header: 'Write Ops/s',
        minSizeNarrow: 96,
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const v = row.writeOpsPerSec;
          if (v == null) return { value: EMPTY_CELL, unit: '' };
          return { value: v.toFixed(0), unit: 'ops/s' };
        },
      }),
      metricColumn<ZFSTableRow>({
        id: 'readBytes',
        header: 'Read',
        hasDecimals: zfs.decimals.diskSpeed,
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const v = row.readBytesPerSec;
          if (v == null) return { value: EMPTY_CELL, unit: '' };
          return formatBytesParts(v, true, zfs.decimals.diskSpeed);
        },
      }),
      metricColumn<ZFSTableRow>({
        id: 'writeBytes',
        header: 'Write',
        hasDecimals: zfs.decimals.diskSpeed,
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const v = row.writeBytesPerSec;
          if (v == null) return { value: EMPTY_CELL, unit: '' };
          return formatBytesParts(v, true, zfs.decimals.diskSpeed);
        },
      }),
      metricColumn<ZFSTableRow>({
        id: 'utilization',
        header: 'Utilization',
        minSizeNarrow: 88,
        hasDecimals: zfs.decimals.diskSpeed,
        showSparklines: general.showSparklines,
        useAbbreviatedUnits: general.useAbbreviatedUnits,
        getValue: (row) => {
          const v = row.utilizationPercent;
          if (v == null) return { value: EMPTY_CELL, unit: '' };
          return formatAsPercentParts(v / 100, zfs.decimals.diskSpeed);
        },
      }),
    ],
    [zfs.decimals.diskSpeed, general.showSparklines, general.useAbbreviatedUnits],
  );

  const rowAttributes = useCallback(
    (row: ZFSTableRow): Record<`data-${string}`, string> => (row.old ? { 'data-old': 'true' } : {}),
    [],
  );

  /** Host detail panel: a nested DataTable of pool rows */
  const renderDetailPanel = useCallback(
    (row: ZFSTableRow) => {
      if (row.type !== 'host') return null;
      const notice = row.notice && (
        <Alert variant="warning" className="my-2 max-w-(--table-visible-width)" data-testid={`zfs-node-notice-${row.name}`}>
          <AlertDescription><CommandText text={row.notice} /></AlertDescription>
        </Alert>
      );
      if (!row.children?.length) return notice || null;
      return (
        <>
          {notice}
          <div className={row.old ? 'opacity-60' : undefined} data-old={row.old ? 'true' : undefined} data-testid={`zfs-pools-${row.name}`}>
            <PoolSubTable
              pools={row.children}
              columns={columns}
              isPoolExpanded={isPoolExpanded}
              togglePoolExpanded={togglePoolExpanded}
              isVdevExpanded={isVdevExpanded}
              toggleVdevExpanded={toggleVdevExpanded}
            />
          </div>
        </>
      );
    },
    [columns, isPoolExpanded, togglePoolExpanded, isVdevExpanded, toggleVdevExpanded],
  );

  // While the connection is down, LiveConnectionNotice speaks for every page.
  if (error && !hasData && isConnected) {
    return (
      <div className="w-full">
        <div className="p-2">
          <p className="text-base text-destructive">
            Error connecting to ZFS stats: {error.message}
          </p>
        </div>
      </div>
    );
  }

  if (!isConnected && !hasData) {
    return (
      <div className="w-full">
        <div className="flex justify-center p-4">
          <Spinner />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 w-full">
      <StaleDataAlert isStale={isStale} />
      <DataTable
        data={tableData}
        columns={columns}
        getRowId={(row) => row.id}
        renderDetailPanel={renderDetailPanel}
        expandedState={expandedState}
        onExpandedChange={handleExpandedChange}
        metricGroups={METRIC_GROUPS}
        rowClassName={rowClassName}
        rowAttributes={rowAttributes}
        enableSorting={false}
      />
    </div>
  );
}
