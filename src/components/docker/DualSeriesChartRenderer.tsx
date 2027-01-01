import type { ECharts, EChartsOption } from 'echarts';
import EChartsLazy from '@/components/charts/EChartsLazy';

interface DualSeriesChartRendererProps {
  option: EChartsOption;
  notMerge?: boolean;
  replaceMerge?: string | string[];
  onChartReady?: (instance: ECharts) => void;
}

export default function DualSeriesChartRenderer({ option, notMerge = true, replaceMerge, onChartReady }: DualSeriesChartRendererProps) {
  return (
    <EChartsLazy
      option={option}
      opts={{ renderer: 'canvas' }}
      notMerge={notMerge}
      replaceMerge={replaceMerge}
      lazyUpdate={true}
      onChartReady={onChartReady}
      className="h-full! w-full!"
    />
  );
}
