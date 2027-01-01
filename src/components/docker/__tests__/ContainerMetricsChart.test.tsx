import { afterEach, describe, it, expect, mock, setSystemTime } from 'bun:test';
import { render } from '@testing-library/react';
import type { EChartsOption, GridComponentOption, LineSeriesOption, XAXisComponentOption } from 'echarts';
import type * as SlideModule from '@/hooks/useEChartSlide';
import type * as SettingsModule from '@/hooks/useSettings';
import { DEFAULT_SETTINGS } from '@/hooks/settingsAtom';
import { mockModule } from '@/lib/test/mock-module';

const general = { ...DEFAULT_SETTINGS.general };
let option: EChartsOption = {};
let slide: Parameters<typeof SlideModule.useEChartSlide>[1] | undefined;

mockModule<typeof SettingsModule>('@/hooks/useSettings', (real) => ({ ...real,
  useGeneralSettings: () => ({ general }) as ReturnType<typeof real.useGeneralSettings>,
}));

mockModule<typeof SlideModule>('@/hooks/useEChartSlide', (real) => ({ ...real,
  useEChartSlide: (...[, options]: Parameters<typeof SlideModule.useEChartSlide>) => {
    slide = options;
    return () => {};
  },
}));

void mock.module('@/components/docker/DualSeriesChartRenderer', () => ({
  default: (props: { option: EChartsOption }) => {
    option = props.option;
    return null;
  },
}));

const { default: ContainerMetricsChart } = await import('@/components/docker/ContainerMetricsChart');

const WIDTH_PX = 700;

function axisLabel(use12HourTime: boolean, time: Date, ageMs = 60_000): string {
  general.use12HourTime = use12HourTime;
  setSystemTime(time.getTime() + ageMs);
  const { container } = render(
    <ContainerMetricsChart dataPoints={[]} active={new Set(['cpu'])} onToggle={() => {}} windowMs={300_000} />,
  );
  const chart = container.querySelector('[data-slot=chart-left-cover]')!.parentElement!;
  Object.defineProperty(chart, 'clientWidth', { value: WIDTH_PX });
  const { formatter } = (option.xAxis as XAXisComponentOption).axisLabel!;
  return (formatter as (value: number) => string)(time.getTime());
}

describe('ContainerMetricsChart time axis', () => {
  const time = new Date(2026, 0, 15, 23, 5, 9);
  afterEach(() => { setSystemTime(); });

  it('shows hours, minutes and seconds in the 24 hour setting', () => {
    expect(axisLabel(false, time)).toBe('23:05:09');
  });

  it('shows hours, minutes and seconds in the 12 hour setting', () => {
    expect(axisLabel(true, time)).toBe('11:05:09 PM');
  });

  it('leaves out a time label that would be cut off at the right edge, until it fits', () => {
    expect(axisLabel(false, time, 1000)).toBe('');
    expect(axisLabel(false, time, 10_000)).toBe('23:05:09');
  });

  it('leaves out a time label once it is past the left end of the plot', () => {
    expect(axisLabel(false, time, 295_000)).toBe('23:05:09');
    expect(axisLabel(false, time, 305_000)).toBe('');
  });

  it('gives the slide the place where the plot ends, and keeps it there', () => {
    axisLabel(false, time);
    const grid = option.grid as GridComponentOption;
    expect(slide?.gridRightPx).toBe(Number(grid.right));
    expect(grid.outerBoundsMode).toBe('none');
  });
});

it('ContainerMetricsChart keeps the pointer off the hidden part left of the plot', () => {
  const { container } = render(
    <ContainerMetricsChart dataPoints={[]} active={new Set(['cpu'])} onToggle={() => {}} />,
  );
  const cover = container.querySelector<HTMLElement>('[data-slot=chart-left-cover]')!;
  expect(cover.style.width).toBe(`${Number((option.grid as GridComponentOption).left)}px`);
  expect(cover.classList.contains('pointer-events-none')).toBe(false);
});

it('ContainerMetricsChart empties the series of a metric that is turned off, because the chart keeps a series that is missing', () => {
  const point = {
    timestamp: 1, cpuPercent: 10, memoryPercent: 20, blockIoReadBytesPerSec: 30, blockIoWriteBytesPerSec: 40, networkRxBytesPerSec: 50, networkTxBytesPerSec: 60,
  };
  render(<ContainerMetricsChart dataPoints={[point]} active={new Set(['memory'])} onToggle={() => {}} />);
  const series = option.series as LineSeriesOption[];
  expect(Object.fromEntries(series.map(({ id, data }) => [id, data]))).toEqual({
    cpu: [], memory: [[1, 20]], blockRead: [], blockWrite: [], networkRx: [], networkTx: [],
  });
});
