import { useRef } from 'react';
import type { EChartsOption } from 'echarts';
import { formatBytes } from '@/formatters/metrics';
import { useGeneralSettings } from '@/hooks/useSettings';
import { LINE_OVERHANG_PX, SLIDE_OVERSCAN_PX, useEChartSlide } from '@/hooks/useEChartSlide';
import { CHART_TOOLTIP } from '@/lib/charts/chart-tooltip';
import { resolveChartColors, resolveChartChromeColors } from '@/lib/charts/css-vars';
import { calculateCleanYAxis } from '@/lib/charts/y-axis';
import EChartsLazy from '@/components/charts/EChartsLazy';
import { EMPTY_CELL } from '@/components/ui/table';

interface TimeSeriesDataPoint {
  timestamp: number;
  /** Null where the worker had no rate (first sample after a reset), drawn as a gap. */
  readBytesPerSec: number | null;
  writeBytesPerSec: number | null;
}

interface ZFSPoolSpeedChartProps {
  poolName: string;
  dataPoints: TimeSeriesDataPoint[];
}

const WINDOW_MS = 60_000;
const GRID = { top: 10, right: 15, bottom: 45, left: 55 };
// Used to turn the width of the hidden part into time. A chart of another width shows a second or two more or less.
const TYPICAL_PLOT_WIDTH_PX = 400;
const SPAN_MS = WINDOW_MS * (1 + SLIDE_OVERSCAN_PX / TYPICAL_PLOT_WIDTH_PX);

// The lines and the time labels move, so they get a canvas of their own. The value labels, grid lines and legend stand still.
const MOVING = { zlevel: 1, xAxisIndex: 0, yAxisIndex: 0 };

/** Hides the lines to the left of the plot area, where they would run through the value labels. The time labels stay visible. */
function clipAtValueAxis(shiftPx: number): string {
  const left = `${GRID.left - shiftPx}px`;
  const bottom = `calc(100% - ${GRID.bottom - LINE_OVERHANG_PX}px)`;
  return `polygon(${left} 0, 100% 0, 100% 100%, 0 100%, 0 ${bottom}, ${left} ${bottom})`;
}

function getChartOption(dataPoints: TimeSeriesDataPoint[], use12HourTime: boolean): EChartsOption {
  const now = Date.now();
  const readPairs = dataPoints.map((d) => [d.timestamp, d.readBytesPerSec] as [number, number | null]);
  const writePairs = dataPoints.map((d) => [d.timestamp, d.writeBytesPerSec] as [number, number | null]);

  const maxValue = Math.max(
    ...dataPoints.map((d) => d.readBytesPerSec ?? 0),
    ...dataPoints.map((d) => d.writeBytesPerSec ?? 0),
    0,
  );
  const { max: yAxisMax, interval: yAxisInterval } = calculateCleanYAxis(maxValue, 'bytes');

  const readColors = resolveChartColors('--chart-read');
  const writeColors = resolveChartColors('--chart-write');
  const chrome = resolveChartChromeColors();

  const timeFormatOpts: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: use12HourTime,
  };

  return {
    animation: false,
    grid: [{ ...GRID, left: GRID.left - SLIDE_OVERSCAN_PX }, GRID],
    tooltip: {
      ...CHART_TOOLTIP,
      backgroundColor: chrome.tooltipBg,
      borderColor: chrome.border,
      textStyle: {
        color: chrome.tooltipText,
        fontSize: 12,
      },
      formatter: (params: unknown) => {
        const paramArray = params as {
          value: [number, number | null];
          marker: string;
          seriesName: string;
        }[];
        const ts = paramArray[0]?.value?.[0];
        const time = ts ? new Date(ts).toLocaleTimeString([], timeFormatOpts) : '';
        const lines = paramArray.map(
          (p) => `${p.marker} ${p.seriesName}: ${p.value[1] === null ? EMPTY_CELL : formatBytes(p.value[1], true)}`
        );
        return `${time}<br/>${lines.join('<br/>')}`;
      },
    },
    legend: {
      show: true,
      bottom: 0,
      textStyle: {
        color: chrome.textMuted,
        fontSize: 11,
      },
      itemWidth: 12,
      itemHeight: 8,
    },
    xAxis: [{
      zlevel: MOVING.zlevel,
      type: 'time',
      min: now - SPAN_MS,
      max: now,
      splitNumber: 5,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        show: true,
        color: chrome.textMuted,
        fontSize: 10,
        formatter: (value: number) => {
          const d = new Date(value);
          return `${d.getMinutes().toString().padStart(2, '0')}:${d.getSeconds().toString().padStart(2, '0')}`;
        },
      },
      splitLine: { show: false },
    }, {
      gridIndex: 1,
      type: 'value',
      show: false,
      axisPointer: { show: false },
    }],
    yAxis: [{
      type: 'value',
      min: 0,
      max: yAxisMax,
      show: false,
    }, {
      gridIndex: 1,
      type: 'value',
      min: 0,
      max: yAxisMax,
      interval: yAxisInterval,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: chrome.textMuted,
        fontSize: 10,
        formatter: (value: number) => formatBytes(value, true, false),
      },
      splitLine: {
        lineStyle: {
          color: chrome.border,
          type: 'dashed',
        },
      },
    }],
    series: [
      {
        name: 'Read',
        type: 'line',
        ...MOVING,
        smooth: true,
        showSymbol: false,
        data: readPairs,
        lineStyle: { color: readColors.line, width: 2 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: readColors.areaStart },
              { offset: 1, color: readColors.areaEnd },
            ],
          },
        },
      },
      {
        name: 'Write',
        type: 'line',
        ...MOVING,
        smooth: true,
        showSymbol: false,
        data: writePairs,
        lineStyle: { color: writeColors.line, width: 2 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: writeColors.areaStart },
              { offset: 1, color: writeColors.areaEnd },
            ],
          },
        },
      },
    ],
  };
}

export default function ZFSPoolSpeedChart({
  poolName,
  dataPoints,
}: ZFSPoolSpeedChartProps) {
  const { general } = useGeneralSettings();
  const option = getChartOption(dataPoints, general.use12HourTime);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const onChartReady = useEChartSlide(wrapperRef, {
    spanMs: SPAN_MS,
    gridRightPx: GRID.right,
    zlevel: MOVING.zlevel,
    clipPath: clipAtValueAxis,
  });

  return (
    <div data-slot="zfs-pool-chart" className="rounded-sm p-4 bg-chart-bg">
      <p className="text-sm font-medium mb-2">
        {poolName}
      </p>
      <div ref={wrapperRef} className="relative h-48">
        <EChartsLazy
          option={option}
          style={{ height: '100%', width: '100%' }}
          opts={{ renderer: 'canvas' }}
          notMerge={false}
          lazyUpdate={true}
          onChartReady={onChartReady}
        />
        {/* Keeps the pointer off the hidden part of the chart, which would show a tooltip for a value that isn't on the screen. */}
        <div data-slot="chart-left-cover" className="absolute left-0 inset-y-0" style={{ width: GRID.left }} />
      </div>
    </div>
  );
}
