import { describe, expect, it, mock } from 'bun:test';
import { render } from '@testing-library/react';
import type { EChartsOption, GridComponentOption } from 'echarts';
import type * as SlideModule from '@/hooks/useEChartSlide';
import { mockModule } from '@/lib/test/mock-module';

let option: EChartsOption = {};
let slide: Parameters<typeof SlideModule.useEChartSlide>[1] | undefined;

mockModule<typeof SlideModule>('@/hooks/useEChartSlide', (real) => ({ ...real,
  useEChartSlide: (...[, options]: Parameters<typeof SlideModule.useEChartSlide>) => {
    slide = options;
    return () => {};
  },
}));

void mock.module('@/components/charts/EChartsLazy', () => ({
  default: (props: { option: EChartsOption }) => {
    option = props.option;
    return null;
  },
}));

const { default: ZFSPoolSpeedChart } = await import('../ZFSPoolSpeedChart');

const LOWER_LEFT_CORNER = /(\d+)px calc\(100% - (\d+)px\)\)$/;

describe('ZFSPoolSpeedChart', () => {
  it('moves the lines and the time labels, and nothing else', () => {
    render(<ZFSPoolSpeedChart poolName="tank" dataPoints={[]} />);
    const layersOf = (parts: unknown) => (parts as { zlevel?: number }[]).map((part) => part.zlevel ?? 0);

    const moving = slide?.zlevel ?? 0;
    expect(layersOf(option.series)).toEqual([moving, moving]);
    expect(layersOf(option.xAxis)[0]).toBe(moving);
    expect(layersOf(option.yAxis)).not.toContain(moving);
    expect(layersOf([option.legend])).not.toContain(moving);
  });

  it('hides the lines beside the value labels at every shift, down to below a line at zero', () => {
    render(<ZFSPoolSpeedChart poolName="tank" dataPoints={[]} />);
    const plot = (option.grid as GridComponentOption[])[1];

    for (const shiftPx of [0, -10]) {
      const [, leftPx, bottomPx] = LOWER_LEFT_CORNER.exec(slide!.clipPath!(shiftPx))!.map(Number);
      expect(leftPx + shiftPx).toBe(Number(plot.left));
      expect(bottomPx).toBeLessThan(Number(plot.bottom));
    }
  });

  it('keeps the pointer off the hidden part left of the plot', () => {
    const { container } = render(<ZFSPoolSpeedChart poolName="tank" dataPoints={[]} />);
    const cover = container.querySelector<HTMLElement>('[data-slot=chart-left-cover]')!;
    expect(cover.style.width).toBe(`${Number((option.grid as GridComponentOption[])[1].left)}px`);
    expect(cover.classList.contains('pointer-events-none')).toBe(false);
  });
});
