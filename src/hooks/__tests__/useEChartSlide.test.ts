import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test';
import type { ECharts } from 'echarts';
import { act, cleanup, renderHook } from '@testing-library/react';
import { installMotionClock } from '@/lib/test/motion-clock';
import { SLIDE_OVERSCAN_PX, useEChartSlide } from '../useEChartSlide';

const START = 1700000000000;
const WIDTH = 612;
const GRID_RIGHT = 12;
const SPAN_MS = 60_000;

/** A chart whose time axis ends at `drawnAt` at its right edge, 10 px for each second. */
function makeChart() {
  const dom = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.dataset.zrDomId = 'zr_0.0';
  const upperCanvas = document.createElement('canvas');
  upperCanvas.dataset.zrDomId = 'zr_1.0';
  dom.append(canvas, upperCanvas);
  let drawnAt = START;
  let onRendered = () => {};
  let disposed = false;
  const setOption = mock(() => {});
  return {
    canvas,
    upperCanvas,
    setOption,
    dispose: () => { disposed = true; },
    redraw: (at: number) => { drawnAt = at; onRendered(); },
    instance: {
      isDisposed: () => disposed,
      getWidth: () => WIDTH,
      getDom: () => dom,
      convertToPixel: (_finder: unknown, time: number) => WIDTH - GRID_RIGHT + (time - drawnAt) / 100,
      setOption,
      on: (_event: string, handler: () => void) => { onRendered = handler; },
    },
  };
}

describe('useEChartSlide', () => {
  let clock: ReturnType<typeof installMotionClock>;
  let originalObserver: typeof IntersectionObserver;

  beforeEach(() => {
    clock = installMotionClock();
    setSystemTime(START);
    originalObserver = globalThis.IntersectionObserver;
    // Without an observer the chart counts as visible.
    // @ts-expect-error The hook handles a browser without this API.
    globalThis.IntersectionObserver = undefined;
  });
  afterEach(() => {
    cleanup();
    globalThis.IntersectionObserver = originalObserver;
    setSystemTime();
    clock.restore();
  });

  function setup(options: Partial<Parameters<typeof useEChartSlide>[1]> = {}) {
    const chart = makeChart();
    const target = { current: document.createElement('div') };
    const { result } = renderHook(() => useEChartSlide(target, { spanMs: SPAN_MS, gridRightPx: GRID_RIGHT, ...options }));
    act(() => { result.current(chart.instance as unknown as ECharts); });
    const at = (ms: number) => { setSystemTime(START + ms); clock.step(); };
    return { ...chart, at };
  }

  it('shifts the canvas as time passes, without redrawing the chart', () => {
    const { canvas, setOption, at } = setup();
    // clock.step() can move the time a little further than asked, so this reads the time of the draw.
    const shiftNow = () => `translateX(${(START - Date.now()) / 100}px)`;
    at(500);
    expect(canvas.style.transform).toBe(shiftNow());
    at(1000);
    expect(canvas.style.transform).toBe(shiftNow());
    expect(setOption).not.toHaveBeenCalled();
  });

  it('moves and clips only the canvas of the given zlevel', () => {
    const { canvas, upperCanvas, at } = setup({ zlevel: 1, clipPath: (shiftPx) => `inset(0 0 0 ${-shiftPx}px)` });
    at(500);
    const px = (Date.now() - START) / 100;
    expect(upperCanvas.style.transform).toBe(`translateX(${-px}px)`);
    expect(upperCanvas.style.clipPath).toBe(`inset(0 0 0 ${px}px)`);
    expect(canvas.style.transform).toBe('');
  });

  it('leaves a disposed chart alone', () => {
    const { canvas, dispose, setOption, at } = setup();
    dispose();
    at(SLIDE_OVERSCAN_PX * 200);
    expect(canvas.style.transform).toBe('');
    expect(setOption).not.toHaveBeenCalled();
  });

  it('resets the shift in the frame of a redraw', () => {
    const { canvas, redraw, at } = setup();
    at(1000);
    redraw(START + 1000);
    expect(canvas.style.transform).toBe('translateX(0px)');
  });

  it('redraws before the strip beyond the left edge runs out when no data comes', () => {
    const { setOption, at } = setup();
    const runsOutAt = SLIDE_OVERSCAN_PX * 100;
    at(runsOutAt - 100);
    expect(setOption).not.toHaveBeenCalled();
    at(runsOutAt + 100);
    expect(setOption).toHaveBeenCalledWith({
      xAxis: { min: Date.now() - SPAN_MS, max: Date.now() },
    });
  });
});
