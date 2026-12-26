import { describe, it, expect, mock } from 'bun:test';
import { render } from '@testing-library/react';
import type { EChartsOption, XAXisComponentOption } from 'echarts';
import type * as ScrollModule from '@/hooks/useEChartTimeScroll';
import type * as SettingsModule from '@/hooks/useSettings';
import { DEFAULT_SETTINGS } from '@/hooks/settingsAtom';
import { mockModule } from '@/lib/test/mock-module';

const general = { ...DEFAULT_SETTINGS.general };
let option: EChartsOption = {};

mockModule<typeof SettingsModule>('@/hooks/useSettings', (real) => ({ ...real,
  useGeneralSettings: () => ({ general }) as ReturnType<typeof real.useGeneralSettings>,
}));

mockModule<typeof ScrollModule>('@/hooks/useEChartTimeScroll', (real) => ({ ...real,
  useEChartTimeScroll: () => () => {},
}));

void mock.module('@/components/docker/DualSeriesChartRenderer', () => ({
  default: (props: { option: EChartsOption }) => {
    option = props.option;
    return null;
  },
}));

const { default: ContainerMetricsChart } = await import('@/components/docker/ContainerMetricsChart');

function axisLabel(use12HourTime: boolean, time: Date): string {
  general.use12HourTime = use12HourTime;
  render(<ContainerMetricsChart dataPoints={[]} active={new Set(['cpu'])} onToggle={() => {}} />);
  const { formatter } = (option.xAxis as XAXisComponentOption).axisLabel!;
  return (formatter as (value: number) => string)(time.getTime());
}

describe('ContainerMetricsChart time axis', () => {
  const time = new Date(2026, 0, 15, 23, 5, 9);

  it('shows hours, minutes and seconds in the 24 hour setting', () => {
    expect(axisLabel(false, time)).toBe('23:05:09');
  });

  it('shows hours, minutes and seconds in the 12 hour setting', () => {
    expect(axisLabel(true, time)).toBe('11:05:09 PM');
  });
});
