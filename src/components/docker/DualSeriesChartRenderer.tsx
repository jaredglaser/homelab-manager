import type { ECharts, EChartsOption } from 'echarts';
import EChartsLazy from '@/components/charts/EChartsLazy';

interface DualSeriesChartRendererProps {
  option: EChartsOption;
  onChartReady?: (instance: ECharts) => void;
}

export default function DualSeriesChartRenderer({ option, onChartReady }: DualSeriesChartRendererProps) {
  return (
    <EChartsLazy
      option={option}
      opts={{ renderer: 'canvas' }}
      // A chart that is rebuilt instead of merged forgets where the pointer is, and its tooltip closes.
      notMerge={false}
      lazyUpdate={true}
      onChartReady={onChartReady}
      className="h-full! w-full!"
    />
  );
}
