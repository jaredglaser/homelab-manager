import { memo, useCallback, useMemo, useRef, useState } from 'react';
import type { EChartsOption } from 'echarts';
import { useGeneralSettings } from '@/hooks/useSettings';
import { useDockerSettings } from '@/hooks/useDockerSettings';
import { LINE_OVERHANG_PX, SLIDE_OVERSCAN_PX, useEChartSlide } from '@/hooks/useEChartSlide';
import { CHART_TOOLTIP } from '@/lib/charts/chart-tooltip';
import { resolveChartColors, resolveChartChromeColors, type ChartChromeColors } from '@/lib/charts/css-vars';
import DualSeriesChartRenderer from '@/components/docker/DualSeriesChartRenderer';
import HorizontalScrollRow from '@/components/shared/HorizontalScrollRow';
import { formatAsPercent, formatBytes, formatBitsSIUnits } from '@/formatters/metrics';
import type { ChartDataPoint } from '@/hooks/useContainerChartData';

export type MetricKey = 'cpu' | 'memory' | 'blockRead' | 'blockWrite' | 'networkRx' | 'networkTx';

interface MetricDef {
  key: MetricKey;
  label: string;
  colorVar: string;
  format: (v: number) => string;
  extract: (d: ChartDataPoint) => number;
}

const METRIC_DEF_BY_KEY = {
  cpu: {
    key: 'cpu',
    label: 'CPU',
    colorVar: '--chart-cpu',
    format: (v) => formatAsPercent(v / 100),
    extract: (d) => d.cpuPercent,
  },
  memory: {
    key: 'memory',
    label: 'Memory',
    colorVar: '--chart-memory',
    format: (v) => formatAsPercent(v / 100),
    extract: (d) => d.memoryPercent,
  },
  blockRead: {
    key: 'blockRead',
    label: 'Block Read',
    colorVar: '--chart-read',
    format: (v) => formatBytes(v, true),
    extract: (d) => d.blockIoReadBytesPerSec,
  },
  blockWrite: {
    key: 'blockWrite',
    label: 'Block Write',
    colorVar: '--chart-write',
    format: (v) => formatBytes(v, true),
    extract: (d) => d.blockIoWriteBytesPerSec,
  },
  networkRx: {
    key: 'networkRx',
    label: 'Net RX',
    colorVar: '--chart-read',
    format: (v) => formatBitsSIUnits(v * 8, true),
    extract: (d) => d.networkRxBytesPerSec,
  },
  networkTx: {
    key: 'networkTx',
    label: 'Net TX',
    colorVar: '--chart-write',
    format: (v) => formatBitsSIUnits(v * 8, true),
    extract: (d) => d.networkTxBytesPerSec,
  },
} satisfies { [K in MetricKey]: MetricDef & { key: K } };

const METRIC_DEFS: MetricDef[] = Object.values(METRIC_DEF_BY_KEY);

interface ContainerMetricsChartProps {
  dataPoints: ChartDataPoint[];
  active: Set<MetricKey>;
  onToggle: (key: MetricKey) => void;
  windowMs?: number;
}

// Used to turn the width of the hidden part into time. A chart of another width shows a few seconds more or less.
const TYPICAL_PLOT_WIDTH_PX = 740;
const GRID = {
  top: 6,
  right: 12,
  bottom: 20,
  left: 30,
  // By default ECharts narrows the plot while a time label enters on the right. The chart would then stop sliding,
  // because useEChartSlide expects the plot to end at the same place in every redraw.
  outerBoundsMode: 'none' as const,
};
const TIME_LABEL_FONT_SIZE = 11;

/** Whether a time label at `value` would be whole: not cut off by the right edge, and not past the left end of the plot. */
function isWholeTimeLabel(label: string, value: number, spanMs: number, chartWidthPx: number): boolean {
  const averageCharacterWidthPx = 0.55 * TIME_LABEL_FONT_SIZE;
  const plotWidthPx = chartWidthPx - GRID.left - GRID.right;
  const fromPlotEndPx = ((Date.now() - value) / spanMs) * plotWidthPx;
  const fitsOnTheRight = GRID.right + fromPlotEndPx >= (label.length * averageCharacterWidthPx) / 2;
  return fitsOnTheRight && fromPlotEndPx <= plotWidthPx - SLIDE_OVERSCAN_PX;
}

function buildOption(
  dataPoints: ChartDataPoint[],
  active: Set<MetricKey>,
  spanMs: number,
  chrome: ChartChromeColors,
  use12HourTime: boolean,
  chartWidthPx: () => number,
): EChartsOption {
  const now = Date.now();

  // One hidden y-axis per series gives each metric its own scale,
  // so CPU%, memory%, bytes/s and bits/s coexist on one canvas without normalization.
  const yAxis = METRIC_DEFS.map(() => ({
    type: 'value' as const,
    show: false,
    scale: true,
  }));

  const timeFormatOpts: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: use12HourTime,
  };

  const series = METRIC_DEFS.map((metric, idx) => {
    const colors = resolveChartColors(metric.colorVar);
    // ECharts merges each option into the last one, so a series that is left out would stay on the chart.
    const data = !active.has(metric.key) ? [] : dataPoints.map((d) => [d.timestamp, metric.extract(d)] as [number, number]);
    return {
      id: metric.key,
      name: metric.label,
      type: 'line' as const,
      smooth: true,
      showSymbol: false,
      yAxisIndex: idx,
      data,
      itemStyle: { color: colors.line },
      lineStyle: {
        color: colors.line,
        width: 2,
      },
      areaStyle: {
        color: {
          type: 'linear' as const,
          x: 0, y: 0, x2: 0, y2: 1,
          colorStops: [
            { offset: 0, color: colors.areaStart },
            { offset: 1, color: colors.areaEnd },
          ],
        },
      },
    };
  });

  return {
    animation: false,
    grid: GRID,
    tooltip: {
      ...CHART_TOOLTIP,
      backgroundColor: chrome.tooltipBg,
      borderColor: chrome.border,
      textStyle: { color: chrome.tooltipText, fontSize: 11 },
      formatter: (params: unknown) => {
        const paramArray = params as { value: [number, number]; marker: string; seriesName: string }[];
        const ts = paramArray[0]?.value?.[0];
        const time = ts ? new Date(ts).toLocaleTimeString([], timeFormatOpts) : '';
        const metricByLabel = Object.fromEntries(METRIC_DEFS.map((m) => [m.label, m]));
        const lines = paramArray.map((p) => {
          const def = metricByLabel[p.seriesName];
          const formatted = def ? def.format(p.value[1]) : String(p.value[1]);
          return `${p.marker} ${p.seriesName}: ${formatted}`;
        });
        return `${time}<br/>${lines.join('<br/>')}`;
      },
    },
    legend: { show: false },
    xAxis: {
      type: 'time',
      min: now - spanMs,
      max: now,
      splitNumber: 5,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: true,
        color: chrome.textMuted,
        fontSize: TIME_LABEL_FONT_SIZE,
        hideOverlap: true,
        formatter: (value: number) => {
          const label = new Date(value).toLocaleTimeString([], timeFormatOpts);
          return isWholeTimeLabel(label, value, spanMs, chartWidthPx()) ? label : '';
        },
      },
      splitLine: { show: false },
    },
    yAxis,
    series,
  };
}

function LegendChip({
  metric,
  isActive,
  currentValue,
  onToggle,
}: {
  metric: MetricDef;
  isActive: boolean;
  currentValue: number;
  onToggle: () => void;
}) {
  const colors = resolveChartColors(metric.colorVar);
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={isActive}
      className="inline-flex shrink-0 items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium whitespace-nowrap transition-all cursor-pointer"
      style={{
        border: isActive && colors.line ? `1px solid ${colors.line}` : '1px solid var(--border)',
        background: isActive ? (colors.line ? `color-mix(in srgb, ${colors.line} 12%, transparent)` : 'transparent') : 'transparent',
        color: isActive ? 'var(--foreground)' : 'var(--text-disabled)',
      }}
    >
      <span
        className="w-2 h-2 rounded-full shrink-0"
        style={{
          background: isActive ? (colors.line || 'var(--border)') : 'var(--text-disabled)',
        }}
      />
      <span>{metric.label}</span>
      {isActive && (
        <span className="font-mono text-[10px] opacity-80 ml-0.5 tabular-nums">
          {metric.format(currentValue)}
        </span>
      )}
    </button>
  );
}

export default memo(function ContainerMetricsChart({
  dataPoints,
  active,
  onToggle,
  windowMs: windowMsProp,
}: ContainerMetricsChartProps) {
  const { general } = useGeneralSettings();
  const { docker } = useDockerSettings();
  const windowMs = windowMsProp ?? docker.chartWindowSeconds * 1000;
  const spanMs = windowMs * (1 + SLIDE_OVERSCAN_PX / TYPICAL_PLOT_WIDTH_PX);
  const chrome = resolveChartChromeColors();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [wrapper, setWrapper] = useState<HTMLDivElement | null>(null);
  const attachWrapper = useCallback((el: HTMLDivElement | null) => {
    wrapperRef.current = el;
    setWrapper(el);
  }, []);

  const option = useMemo(
    () => buildOption(dataPoints, active, spanMs, chrome, general.use12HourTime, () => (wrapper?.clientWidth ?? 0) + SLIDE_OVERSCAN_PX),
    // resolveChartChromeColors() reads getComputedStyle on every call and returns a new object,
    // so chrome is never reference-stable. Omitting it is safe: theme changes also cause
    // parent re-renders which update dataPoints, triggering a memo recompute.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataPoints, active, spanMs, general.use12HourTime, wrapper],
  );

  const onChartReady = useEChartSlide(wrapperRef, { spanMs, gridRightPx: GRID.right });

  const currentValues = useMemo(() => {
    const last = dataPoints.at(-1);
    if (!last) return {} as Record<MetricKey, number>;
    return Object.fromEntries(METRIC_DEFS.map((m) => [m.key, m.extract(last)])) as Record<MetricKey, number>;
  }, [dataPoints]);

  return (
    <div className="flex flex-col h-full rounded-sm overflow-hidden bg-chart-bg">
      <div ref={attachWrapper} className="relative flex-1 min-h-0 overflow-hidden">
        <div className="absolute inset-y-0 right-0" style={{ left: -SLIDE_OVERSCAN_PX }}>
          <DualSeriesChartRenderer option={option} onChartReady={onChartReady} />
        </div>
        <div
          data-slot="chart-left-cover"
          className="absolute left-0 top-0 bg-chart-bg"
          style={{ width: GRID.left, bottom: GRID.bottom - LINE_OVERHANG_PX }}
        />
      </div>
      <div className="border-t border-border shrink-0">
        <HorizontalScrollRow bgVar="--chart-bg">
          {METRIC_DEFS.map((m) => (
            <LegendChip
              key={m.key}
              metric={m}
              isActive={active.has(m.key)}
              currentValue={currentValues[m.key] ?? 0}
              onToggle={() => onToggle(m.key)}
            />
          ))}
        </HorizontalScrollRow>
      </div>
    </div>
  );
});
