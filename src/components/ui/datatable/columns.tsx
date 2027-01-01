import { type ColumnDef, type CellContext } from '@tanstack/react-table';
import type { DataTableFeatures } from '@/components/ui/datatable/tableFeatures';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { cn } from '@/lib/utils/cn';
import type { ReactNode } from 'react';
import type { RowData } from '@tanstack/react-table';
import { MetricCell } from '@/components/ui/datatable/MetricCell';
import { RowName } from '@/components/ui/datatable/RowName';
import { MetricHeaderCell } from '@/components/ui/datatable/MetricHeaderCell';

const METRIC_COL_SIZE = 180;
const METRIC_COL_SIZE_COMPACT = 115;
/** Room for four digits and the unit "M/s". */
const METRIC_COL_SIZE_NARROW = 73;
/** Room for three digits with two decimals and the unit "M/s". */
const METRIC_COL_SIZE_NARROW_DECIMALS = 91;

/**
 * Creates a metric column that renders MetricCell with an optional sparkline.
 *
 * Callers pass showSparklines and useAbbreviatedUnits from their settings
 * context, since settings hooks cannot be called inside a column factory.
 */
export function metricColumn<TRow extends RowData>(opts: {
  id: string;
  header: string;
  getValue: (row: TRow) => { value: string; unit: string };
  getSparklineData?: (row: TRow) => { timestamp: number; value: number }[];
  /** Host-prefixed entity id that keys the sparkline accumulator across remounts */
  getSparklineEntityId?: (row: TRow) => string | undefined;
  sparklineColor?: string;
  getIsStale?: (row: TRow) => boolean;
  hasDecimals?: boolean;
  /** Whether sparklines are turned on (default: on if there is a sparklineColor). They still show only in a table wide enough for them. */
  showSparklines?: boolean;
  /** Whether to abbreviate unit labels (default: false) */
  useAbbreviatedUnits?: boolean;
  /** Pixels that a long header or unit needs in a narrow table. */
  minSizeNarrow?: number;
}): ColumnDef<DataTableFeatures, TRow, unknown> {
  return {
    id: opts.id,
    header: () => <MetricHeaderCell>{opts.header}</MetricHeaderCell>,
    cell: ({ row }: CellContext<DataTableFeatures, TRow, unknown>) => {
      const { value, unit } = opts.getValue(row.original);
      const entityId = opts.getSparklineEntityId?.(row.original);
      return (
        <MetricCell
          value={value}
          unit={unit}
          showSparklines={opts.showSparklines ?? !!opts.sparklineColor}
          useAbbreviatedUnits={opts.useAbbreviatedUnits ?? false}
          sparklineData={opts.getSparklineData?.(row.original)}
          sparklineColor={opts.sparklineColor}
          sparklineKey={entityId ? `${entityId}:${opts.id}` : undefined}
          hasDecimals={opts.hasDecimals}
          isStale={opts.getIsStale?.(row.original)}
        />
      );
    },
    size: METRIC_COL_SIZE_COMPACT,
    meta: {
      sizeNarrow: Math.max(opts.hasDecimals ? METRIC_COL_SIZE_NARROW_DECIMALS : METRIC_COL_SIZE_NARROW, opts.minSizeNarrow ?? 0),
      sizeCompact: METRIC_COL_SIZE_COMPACT,
      sizeFull: METRIC_COL_SIZE,
    },
  };
}

/**
 * Creates a name column that renders an entity label with optional
 * icon, indent padding, and status indicator.
 * Accepts a custom cell override for domain-specific name cells.
 */
export function nameColumn<TRow extends RowData>(opts: {
  getLabel: (row: TRow) => string;
  getIcon?: (row: TRow) => string | undefined;
  getIndent?: (row: TRow) => number;
  getStatusColor?: (row: TRow) => string;
  size?: number;
  cell?: (props: CellContext<DataTableFeatures, TRow, unknown>) => ReactNode;
}): ColumnDef<DataTableFeatures, TRow, unknown> {
  return {
    id: 'name',
    header: 'Name',
    cell: opts.cell ?? (({ row }: CellContext<DataTableFeatures, TRow, unknown>) => {
      const label = opts.getLabel(row.original);
      const indent = opts.getIndent?.(row.original) ?? 0;
      const statusColor = opts.getStatusColor?.(row.original);
      const icon = opts.getIcon?.(row.original);

      return (
        <div
          className="flex items-center gap-2 min-w-0 truncate"
          style={indent > 0 ? { paddingLeft: indent * 12 } : undefined}
        >
          {statusColor && (
            <span
              className="shrink-0 w-2 h-2 rounded-full"
              style={{ backgroundColor: statusColor }}
            />
          )}
          {icon && (
            <img
              src={icon}
              alt=""
              className="shrink-0 w-4 h-4 object-contain"
            />
          )}
          <RowName>{label}</RowName>
        </div>
      );
    }),
    size: opts.size,
    meta: { minWidth: 200, minWidthNarrow: 84 },
  };
}

const STATUS_BADGE_CLASSES = {
  success: 'border-success text-success',
  warning: 'border-warning text-warning',
  error: 'border-destructive text-destructive',
  default: 'border-border text-foreground',
} as const;

/**
 * Creates a status column that renders an outlined Badge with the entity's status.
 * A narrow table has no room for it, so the name cell shows the status with `NameWithNarrowStatus` instead.
 */
export function statusColumn<TRow extends RowData>(opts: {
  id: string;
  getValue: (row: TRow) => string;
  getColor: (row: TRow) => 'success' | 'default' | 'warning' | 'error';
  size?: number;
}): ColumnDef<DataTableFeatures, TRow, unknown> {
  return {
    id: opts.id,
    header: 'Status',
    cell: ({ row }: CellContext<DataTableFeatures, TRow, unknown>) => (
      <Badge variant="outline" className={STATUS_BADGE_CLASSES[opts.getColor(row.original)]}>
        {opts.getValue(row.original)}
      </Badge>
    ),
    size: opts.size,
    meta: { hiddenWhenNarrow: true },
  };
}

/**
 * Creates a progress column that renders a LinearProgress bar with a label.
 * Bar color is determined by value: >90% error, >70% warning, else success.
 */
export function progressColumn<TRow extends RowData>(opts: {
  id: string;
  header?: string;
  getValue: (row: TRow) => number;
  getLabel: (row: TRow) => string;
  size?: number;
}): ColumnDef<DataTableFeatures, TRow, unknown> {
  return {
    id: opts.id,
    header: opts.header ?? opts.id.charAt(0).toUpperCase() + opts.id.slice(1),
    cell: ({ row }: CellContext<DataTableFeatures, TRow, unknown>) => {
      const value = opts.getValue(row.original);
      const label = opts.getLabel(row.original);
      const barClasses =
        value > 90
          ? { track: 'bg-destructive/30', bar: 'bg-destructive' }
          : value > 70
            ? { track: 'bg-warning/30', bar: 'bg-warning' }
            : { track: 'bg-success/30', bar: 'bg-success' };

      return (
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex-1 min-w-0">
            <Progress
              value={Math.min(100, Math.max(0, value))}
              className={cn('h-1', barClasses.track)}
              indicatorClassName={barClasses.bar}
            />
          </div>
          <span className="shrink-0 min-w-[5ch] text-right text-xs tabular-nums text-muted-foreground">
            {label}
          </span>
        </div>
      );
    },
    size: opts.size,
  };
}
