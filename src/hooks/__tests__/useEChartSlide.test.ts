import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from 'bun:test';
import { init, type ECharts } from 'echarts';
import { act, cleanup, renderHook } from '@testing-library/react';
import { installMotionClock } from '@/lib/test/motion-clock';
import { SLIDE_OVERSCAN_PX, useEChartSlide } from '../useEChartSlide';

const START = 1700000000000;
const WIDTH = 612;
const GRID_RIGHT = 12;
const LEFT = 40;
const TOP = 300;
const SPAN_MS = 60_000;

/** A chart whose time axis ends at `drawnAt` at its right edge, 10 px for each second. */
function makeChart() {
  const dom = document.createElement('div');
  const canvas = document.createElement('canvas');
  canvas.dataset.zrDomId = 'zr_0.0';
  const upperCanvas = document.createElement('canvas');
  upperCanvas.dataset.zrDomId = 'zr_1.0';
  dom.append(canvas, upperCanvas);
  dom.getBoundingClientRect = () => new DOMRect(LEFT, TOP, WIDTH, 200);
  let drawnAt = START;
  let onRendered = () => {};
  let disposed = false;
  const setOption = mock(() => {});
  const dispatchAction = mock(() => {});
  const pointerHandlers: Record<string, (event: { offsetX: number; event: MouseEvent }) => void> = {};
  return {
    canvas,
    upperCanvas,
    setOption,
    dispatchAction,
    /** Puts the pointer on a place in the chart's container. As in a browser, `offsetX` counts from the shifted canvas. */
    pointerTo: (x: number, y: number) => {
      const shiftPx = Number(/-?[\d.]+/.exec(canvas.style.transform)?.[0] ?? 0);
      pointerHandlers.mousemove({ offsetX: x - shiftPx, event: new MouseEvent('mousemove', { clientX: LEFT + x, clientY: TOP + y }) });
    },
    pointerOut: () => { pointerHandlers.globalout({ offsetX: 0, event: new MouseEvent('mouseout') }); },
    dispose: () => { disposed = true; },
    redraw: (at: number) => { drawnAt = at; onRendered(); },
    instance: {
      isDisposed: () => disposed,
      getWidth: () => WIDTH,
      getDom: () => dom,
      convertToPixel: (_finder: unknown, time: number) => WIDTH - GRID_RIGHT + (time - drawnAt) / 100,
      setOption,
      dispatchAction,
      getZr: () => ({ on: (event: string, handler: (typeof pointerHandlers)[string]) => { pointerHandlers[event] = handler; } }),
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

  it.each([0, 1])('finds the canvas of zlevel %i in a chart drawn by the real ECharts', (zlevel) => {
    // Happy DOM can't draw. ECharts only needs something that accepts every drawing call.
    const drawing: unknown = new Proxy(() => {}, { get: (_target, key) => (key === Symbol.toPrimitive ? () => 0 : drawing), apply: () => drawing });
    const getContext = spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(drawing as never);
    const instance = init(document.createElement('div'), null, { renderer: 'canvas', width: WIDTH, height: 200 });
    try {
      const { result } = renderHook(() =>
        useEChartSlide({ current: document.createElement('div') }, { spanMs: SPAN_MS, gridRightPx: GRID_RIGHT, zlevel }));
      act(() => { result.current(instance); });
      const now = Date.now();
      instance.setOption({
        animation: false,
        grid: { left: 0, right: GRID_RIGHT },
        xAxis: { type: 'time', min: now - SPAN_MS, max: now },
        yAxis: { type: 'value' },
        series: [{ type: 'line', zlevel: 1, data: [[now - SPAN_MS, 1], [now, 2]] }],
      });
      setSystemTime(now + 1000);
      clock.step();

      const canvases = [...instance.getDom().querySelectorAll('canvas')];
      const moved = canvases.map((canvas) => canvas.style.transform !== '');
      expect(moved).toEqual([zlevel === 0, zlevel === 1]);
    } finally {
      instance.dispose();
      getContext.mockRestore();
    }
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

  it('moves the tooltip to the point under a resting pointer after each redraw', () => {
    const { redraw, pointerTo, dispatchAction } = setup();
    pointerTo(200, 50);
    redraw(START + 1000);
    redraw(START + 2000);
    expect(dispatchAction).toHaveBeenCalledTimes(2);
    expect(dispatchAction).toHaveBeenLastCalledWith({ type: 'updateAxisPointer', x: 200, y: 50 });
  });

  it('keeps the place of a pointer that came to rest while the canvas was shifted', () => {
    const { canvas, at, redraw, pointerTo, dispatchAction } = setup();
    at(1000);
    expect(canvas.style.transform).not.toBe('');
    pointerTo(200, 50);
    redraw(START + 2000);
    expect(dispatchAction).toHaveBeenLastCalledWith({ type: 'updateAxisPointer', x: 200, y: 50 });
  });

  it('leaves the tooltip alone when the chart is drawn again at the same time', () => {
    const { redraw, pointerTo, dispatchAction } = setup();
    pointerTo(200, 50);
    redraw(START + 1000);
    redraw(START + 1000);
    expect(dispatchAction).toHaveBeenCalledTimes(1);
  });

  it('opens no tooltip once the pointer has left the chart', () => {
    const { redraw, pointerTo, pointerOut, dispatchAction } = setup();
    pointerTo(200, 50);
    pointerOut();
    redraw(START + 1000);
    expect(dispatchAction).not.toHaveBeenCalled();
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
