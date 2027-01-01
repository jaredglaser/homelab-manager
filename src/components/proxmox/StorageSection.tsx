import { useMemo } from 'react';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { ChevronRight } from 'lucide-react';
import type { ColumnDef } from '@tanstack/react-table';
import type { DataTableFeatures } from '@/components/ui/datatable/tableFeatures';
import type { ProxmoxStorage } from '@/types/proxmox';
import { formatAsPercentParts, formatBytesParts } from '@/formatters/metrics';
import { EMPTY_CELL } from '@/components/ui/table';
import { DataTable, type MetricGroup } from '@/components/ui/datatable/DataTable';
import { nameColumn, statusColumn, metricColumn, progressColumn } from '@/components/ui/datatable/columns';
import { StorageCell } from '@/components/proxmox/StorageCell';

interface StorageSectionProps {
  storages: ProxmoxStorage[];
  expanded: boolean;
  onToggle: () => void;
  showSparklines: boolean;
  useAbbreviatedUnits: boolean;
}

const BORDER_CLASS = 'border-t border-border';

const metricGroups: MetricGroup[] = [
  { label: 'Used / Available', columnIds: ['used', 'available'] },
  { label: 'Usage', columnIds: ['usage'] },
];

function buildColumns(showSparklines: boolean, useAbbreviatedUnits: boolean): ColumnDef<DataTableFeatures, ProxmoxStorage, unknown>[] {
  return [
    nameColumn<ProxmoxStorage>({
      getLabel: (row) => row.storage,
      cell: ({ row }) => (
        <StorageCell name={row.original.storage} type={row.original.type} active={row.original.active === 1} />
      ),
    }),
    statusColumn<ProxmoxStorage>({
      id: 'status',
      getValue: (row) => (row.active ? 'active' : 'inactive'),
      getColor: (row) => (row.active ? 'success' : 'default'),
    }),
    metricColumn<ProxmoxStorage>({
      id: 'used',
      header: 'Used',
      showSparklines,
      useAbbreviatedUnits,
      getValue: (row) => {
        if (row.total <= 0) return { value: EMPTY_CELL, unit: '' };
        return formatBytesParts(row.used, false, false);
      },
    }),
    metricColumn<ProxmoxStorage>({
      id: 'available',
      header: 'Available',
      minSizeNarrow: 80,
      showSparklines,
      useAbbreviatedUnits,
      getValue: (row) => {
        if (row.total <= 0) return { value: EMPTY_CELL, unit: '' };
        return formatBytesParts(row.avail, false, false);
      },
    }),
    progressColumn<ProxmoxStorage>({
      id: 'usage',
      getValue: (row) => (row.total > 0 ? Math.min(row.used_fraction * 100, 100) : 0),
      getLabel: (row) => {
        if (row.total <= 0) return EMPTY_CELL;
        return `${formatAsPercentParts(row.used_fraction, true).value}%`;
      },
    }),
  ];
}

export function StorageSection({ storages, expanded, onToggle, showSparklines, useAbbreviatedUnits }: Readonly<StorageSectionProps>) {
  const sorted = useMemo(
    () => [...storages].sort((a, b) => a.storage.localeCompare(b.storage)),
    [storages],
  );

  const columns = useMemo(() => buildColumns(showSparklines, useAbbreviatedUnits), [showSparklines, useAbbreviatedUnits]);

  return (
    <>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className={`flex items-center gap-2 px-4 py-2 w-full text-left cursor-pointer ${BORDER_CLASS} bg-level1`}
      >
        <ChevronRight
          size={16}
          className={`transition-transform duration-200 shrink-0 ${expanded ? 'rotate-90' : ''}`}
        />
        <span className="font-semibold text-sm">
          Storage ({storages.length})
        </span>
      </button>

      <Collapsible open={expanded}>
        <CollapsibleContent>
        <div className="bg-accent border-b border-border">
          <DataTable
            data={sorted}
            columns={columns}
            getRowId={(row) => `${row.host}/${row.node}/${row.storage}`}
            metricGroups={metricGroups}
            enableSorting={false}
            enableColumnResizing={false}
            enableColumnVisibility={false}
          />
        </div>
        </CollapsibleContent>
      </Collapsible>
    </>
  );
}
