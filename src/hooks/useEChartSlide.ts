import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ECharts } from 'echarts';
import { useVisibleRAF } from '@/hooks/useVisibleRAF';

/** Width of the part of the chart that is drawn but hidden on the left. While the chart slides, this part leaves the screen instead of visible data. */
export const SLIDE_OVERSCAN_PX = 24;

/**
 * How far below the plot area the hidden part must stay covered. Half the thickness of a line at the lowest value is
 * drawn there, and would otherwise show to the left of the chart.
 */
export const LINE_OVERHANG_PX = 4;

interface SlideOptions {
  /** Time between the two ends of the chart's first x-axis, the hidden part on the left included. */
  spanMs: number;
  gridRightPx: number;
  /** ECharts draws each `zlevel` on its own canvas. Only the canvas of this `zlevel` moves. */
  zlevel?: number;
  /** CSS clip path for the moving canvas. `shiftPx` is 0 or negative, and says how far the canvas is moved. */
  clipPath?: (shiftPx: number) => string;
}

/**
 * Keeps the tooltip and the marker line on what is under a resting pointer. By itself, ECharts leaves the marker line on
 * the point where the pointer last moved, and that point leaves the chart on the left as time passes.
 */
function followRestingPointer(instance: ECharts): () => void {
  let pointer: { x: number; y: number } | null = null;
  let drawnAxisPx: number | null = null;
  const zr = instance.getZr();
  zr.on('mousemove', ({ event }) => {
    if (!(event instanceof MouseEvent)) return;
    // The event's own offset counts from the canvas, which the slide has moved. The container stands still.
    const container = instance.getDom().getBoundingClientRect();
    pointer = { x: event.clientX - container.left, y: event.clientY - container.top };
  });
  zr.on('globalout', () => { pointer = null; });
  return () => {
    // Moving the marker line renders the chart too. Only a moved time axis needs another look, or this would never end.
    const axisPx = Number(instance.convertToPixel({ xAxisIndex: 0 }, 0));
    if (axisPx === drawnAxisPx) return;
    drawnAxisPx = axisPx;
    if (pointer) instance.dispatchAction({ type: 'updateAxisPointer', ...pointer });
  };
}

/**
 * Moves an ECharts time chart to the left between redraws by shifting its canvas, instead of redrawing it at every step.
 * Everything on that canvas must move with time: a y-axis label would slide along. Data updates redraw the chart, which
 * resets the shift. Attach the returned callback as `onChartReady`.
 */
export function useEChartSlide(
  targetRef: RefObject<Element | null>,
  { spanMs, gridRightPx, zlevel = 0, clipPath }: SlideOptions,
): (instance: ECharts) => void {
  const [chart, setChart] = useState<ECharts | null>(null);
  const slide = (instance: ECharts) => {
    if (instance.isDisposed()) return;
    const now = Date.now();
    const shift = instance.getWidth() - gridRightPx - Number(instance.convertToPixel({ xAxisIndex: 0 }, now));
    if (!Number.isFinite(shift)) return;
    if (shift < -SLIDE_OVERSCAN_PX) {
      // Without new data nothing else redraws the chart, and a gap would open at its right edge.
      instance.setOption({ xAxis: { min: now - spanMs, max: now } });
      return;
    }
    const shiftPx = Math.min(0, shift);
    for (const canvas of instance.getDom().querySelectorAll<HTMLCanvasElement>(`canvas[data-zr-dom-id^="zr_${zlevel}."]`)) {
      canvas.style.transform = `translateX(${shiftPx}px)`;
      if (clipPath) canvas.style.clipPath = clipPath(shiftPx);
    }
  };
  const slideRef = useRef(slide);
  useEffect(() => { slideRef.current = slide; });

  const onChartReady = useCallback((instance: ECharts) => {
    // A redrawn chart ends at the current time again. Until its shift is reset, it would show too far to the left.
    const updateTooltip = followRestingPointer(instance);
    instance.on('rendered', () => {
      slideRef.current(instance);
      updateTooltip();
    });
    setChart(instance);
  }, []);

  useVisibleRAF(targetRef, () => { if (chart) slide(chart); });

  return onChartReady;
}
