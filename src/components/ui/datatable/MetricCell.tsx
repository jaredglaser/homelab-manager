import { memo, type ReactNode } from 'react';
import SparklineCell from '@/components/ui/datatable/SparklineCell';
import { useNarrowTable, useSparklinesFit } from '@/components/ui/datatable/layout-context';
import { abbreviateUnit } from '@/lib/utils/abbreviate-unit';


interface MetricCellProps {
  /** The numeric value to display */
  value: string;
  /** The unit (e.g., "%", "MiB/s", "Kbps") */
  unit: string;
  /** Whether sparklines are turned on. They still show only in a table wide enough for them. */
  showSparklines: boolean;
  /** Whether to abbreviate unit labels */
  useAbbreviatedUnits: boolean;
  /** Pre-rendered sparkline element (e.g., LinearProgress). Prefer sparklineData+sparklineColor for memo. */
  sparkline?: ReactNode;
  /** Time-series data for auto-rendered SparklineCell */
  sparklineData?: { timestamp: number; value: number }[];
  /** CSS variable for sparkline color (e.g., "--chart-cpu") */
  sparklineColor?: string;
  /** Stable, host-prefixed key for the sparkline accumulator (entity id + metric) */
  sparklineKey?: string;
  /** Whether decimals are enabled - affects reserved width */
  hasDecimals?: boolean;
  /** Whether the data is stale (desaturate visuals) */
  isStale?: boolean;
}

export const MetricCell = memo(function MetricCell({
  value,
  unit,
  showSparklines,
  useAbbreviatedUnits,
  sparkline,
  sparklineData,
  sparklineColor,
  sparklineKey,
  hasDecimals = false,
  isStale = false,
}: Readonly<MetricCellProps>) {
  const sparklinesVisible = useSparklinesFit() && showSparklines;

  // Reserve minimum space to prevent layout shift on typical values,
  // but allow growth for larger numbers (e.g., 5+ digit ops/s)
  const valueWidthClass = hasDecimals ? 'min-w-[6ch]' : 'min-w-[4ch]';

  const narrow = useNarrowTable();
  const displayUnit = useAbbreviatedUnits || narrow ? abbreviateUnit(unit) : unit;
  // Abbreviated units are narrower, adjust width accordingly
  const unitWidthClass = useAbbreviatedUnits ? 'w-10' : 'w-14';

  // Render sparkline: prefer data+color props (memo-friendly), fall back to ReactNode
  // Check length to avoid creating sparklines for host/aggregate rows with empty arrays
  const dataSparkline = sparklineData?.length && sparklineColor && sparklineKey
    ? <SparklineCell data={sparklineData} color={sparklineColor} seriesKey={sparklineKey} />
    : null;
  const sparklineElement = sparklinesVisible
    ? sparkline ?? dataSparkline
    : null;

  // Rows without a sparkline leave the same space free, so their numbers line up with rows that have one
  const sparklinePlaceholder = sparklinesVisible && !sparklineElement ? (
    <div className="shrink-0" style={{ width: 60, height: 24 }} />
  ) : null;

  const staleClass = isStale ? 'opacity-50 saturate-50' : '';

  return (
    <div className="flex items-center gap-2 narrow-table:gap-1">
      {sparklineElement || sparklinePlaceholder}

      <span className={`${valueWidthClass} shrink-0 text-right tabular-nums transition-opacity duration-200 ${staleClass}`}>
        {value}
      </span>

      <span className={`${unitWidthClass} min-w-0 text-left text-xs font-mono text-muted-foreground transition-opacity duration-200 ${staleClass}`}>
        {displayUnit}
      </span>
    </div>
  );
});
