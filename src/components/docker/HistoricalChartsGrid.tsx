import { memo, useMemo } from 'react';
import type { DockerStatsRow } from '@/types/docker';
import { formatAsPercent, formatBytes, formatBitsSIUnits } from '@/formatters/metrics';
import { pointsWithGaps, type ChartPoint } from '@/lib/charts/gaps';
import HistoricalMetricChart from '@/components/docker/HistoricalMetricChart';
import type { MetricType } from '@/components/docker/MetricCheckboxes';
import { cn } from '@/lib/utils/cn';

interface HistoricalChartsGridProps {
  data: DockerStatsRow[];
  selectedMetrics: Set<MetricType>;
  from: number;
  to: number;
}

interface MetricConfig {
  label: string;
  colorVar: string;
  extract: (row: DockerStatsRow) => number | null;
  formatValue: (value: number) => string;
}

const METRIC_CONFIGS: Record<MetricType, MetricConfig> = {
  cpu: {
    label: 'CPU %',
    colorVar: '--chart-cpu',
    extract: (r) => r.cpu_percent,
    formatValue: (v) => formatAsPercent(v / 100),
  },
  memory: {
    label: 'Memory %',
    colorVar: '--chart-memory',
    extract: (r) => r.memory_percent,
    formatValue: (v) => formatAsPercent(v / 100),
  },
  blockRead: {
    label: 'Block Read',
    colorVar: '--chart-read',
    extract: (r) => r.block_io_read_bytes_per_sec,
    formatValue: (v) => formatBytes(v, true),
  },
  blockWrite: {
    label: 'Block Write',
    colorVar: '--chart-write',
    extract: (r) => r.block_io_write_bytes_per_sec,
    formatValue: (v) => formatBytes(v, true),
  },
  networkRx: {
    label: 'Network RX',
    colorVar: '--chart-read',
    extract: (r) => r.network_rx_bytes_per_sec,
    formatValue: (v) => formatBitsSIUnits(v * 8, true),
  },
  networkTx: {
    label: 'Network TX',
    colorVar: '--chart-write',
    extract: (r) => r.network_tx_bytes_per_sec,
    formatValue: (v) => formatBitsSIUnits(v * 8, true),
  },
};

export default memo(function HistoricalChartsGrid({
  data,
  selectedMetrics,
  from,
  to,
}: HistoricalChartsGridProps) {
  const chartDataByMetric = useMemo(() => {
    const result: Partial<Record<MetricType, ChartPoint[]>> = {};
    for (const metric of selectedMetrics) {
      result[metric] = pointsWithGaps(data, METRIC_CONFIGS[metric].extract);
    }
    return result;
  }, [data, selectedMetrics]);

  const metrics = Array.from(selectedMetrics);

  return (
    <div className={cn('grid grid-cols-1 gap-3', metrics.length !== 1 && 'xl:grid-cols-2')}>
      {metrics.map((metric) => {
        const config = METRIC_CONFIGS[metric];
        const dataPoints = chartDataByMetric[metric] ?? [];
        return (
          <HistoricalMetricChart
            key={metric}
            title={config.label}
            dataPoints={dataPoints}
            colorVar={config.colorVar}
            formatValue={config.formatValue}
            from={from}
            to={to}
          />
        );
      })}
    </div>
  );
});
