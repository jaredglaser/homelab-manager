import type { ECharts, TooltipComponentOption } from 'echarts';
import { z } from 'zod';

const zAxisPointerEvent = z.object({ axesInfo: z.array(z.object({ value: z.number() })) });

/** How far a pointer may move between press and release and still count as a tap or click. */
const TAP_MOVE_PX = 6;
/** How close to the held point a tap or click lets go of it. A finger covers many points at once. */
const LET_GO_TOUCH_PX = 16;
const LET_GO_MOUSE_PX = 5;

const tooltipClass = 'translate-x-(--chart-tooltip-shift) in-data-tooltip-held:transition-none!';

/**
 * Tooltip options for a chart with `attachChartTooltip`, which opens and moves the tooltip in place of ECharts. A held
 * tooltip slides with the chart, so it must not glide to each new place as ECharts does by default.
 */
export const CHART_TOOLTIP = {
  trigger: 'axis',
  triggerOn: 'none',
  confine: true,
  className: tooltipClass,
} satisfies TooltipComponentOption;

interface Place {
  x: number;
  y: number;
}

interface HeldPoint {
  time: number;
  /** Height at which the tooltip stands. */
  y: number;
}

interface ChartTooltipOptions {
  /** How far the chart's canvas is moved at the moment, 0 or negative. */
  shiftPx?: () => number;
  /** Width at the left end of the plot that the user can't see. */
  hiddenLeftPx?: number;
}

/**
 * Shows the values under the mouse. A tap or click holds its point: the tooltip then stays with that point while the
 * chart moves. The same point again, a tap or click elsewhere on the page, or Escape lets go.
 */
export function attachChartTooltip(instance: ECharts, { shiftPx = () => 0, hiddenLeftPx = 0 }: ChartTooltipOptions = {}) {
  const container = instance.getDom();
  const listeners = new AbortController();
  let mouse: Place | null = null;
  let held: HeldPoint | null = null;
  let press: { at: Place; before: HeldPoint | null; onHeld: boolean; dragged: boolean } | null = null;
  let shownTime: number | null = null;
  let heldShiftPx = 0;
  let drawnAxisPx: number | null = null;

  // Moving the canvas to the left leaves a strip without a chart at the right end and brings hidden chart in at the left.
  const inPlot = ({ x, y }: Place) =>
    [x - shiftPx(), x - hiddenLeftPx].every((px) => instance.containPixel({ gridIndex: 0 }, [px, y]));
  const timeAt = (x: number) => Number(instance.convertFromPixel({ xAxisIndex: 0 }, x - shiftPx()));
  const pxOf = (time: number) => Number(instance.convertToPixel({ xAxisIndex: 0 }, time)) + shiftPx();
  const placeOf = (event: PointerEvent): Place => {
    const { left, top } = container.getBoundingClientRect();
    return { x: event.clientX - left, y: event.clientY - top };
  };

  const show = (time: number, { x, y }: Place) => {
    instance.dispatchAction({ type: 'updateAxisPointer', x, y, axesInfo: [{ axisDim: 'x', axisIndex: 0, value: time }] });
  };

  const draw = () => {
    if (held && !inPlot({ x: pxOf(held.time), y: held.y })) held = null;
    container.toggleAttribute('data-tooltip-held', held !== null);
    container.style.setProperty('--chart-tooltip-shift', '0px');
    heldShiftPx = shiftPx();
    if (held) {
      show(held.time, { x: pxOf(held.time), y: held.y });
    } else if (mouse && inPlot(mouse)) {
      show(timeAt(mouse.x), mouse);
    } else if (shownTime !== null) {
      instance.dispatchAction({ type: 'updateAxisPointer', currTrigger: 'leave' });
    }
  };

  const hold = (place: Place) => {
    held = inPlot(place) ? { time: timeAt(place.x), y: place.y } : null;
    draw();
    if (!held) return;
    // ECharts picks the data point next to the given time. That point is held, not the place between two points.
    held = shownTime === null ? null : { ...held, time: shownTime };
    draw();
  };

  // A finger easily slides off a chart that is not high. It then picks the nearest point that is still on the chart.
  const nearestInPlot = (at: Place, picked: HeldPoint): Place => {
    const pickedX = pxOf(picked.time);
    const y = inPlot({ x: pickedX, y: at.y }) ? at.y : picked.y;
    const step = Math.sign(pickedX - at.x);
    let { x } = at;
    while (!inPlot({ x, y }) && (pickedX - x) * step > 0) x += step;
    return { x, y };
  };

  const letGo = () => {
    held = null;
    draw();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    const at = placeOf(event);
    const touch = event.pointerType === 'touch';
    const onHeld = held !== null && Math.abs(at.x - pxOf(held.time)) <= (touch ? LET_GO_TOUCH_PX : LET_GO_MOUSE_PX);
    press = { at, before: held, onHeld, dragged: false };
    if (touch && !onHeld) hold(at);
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const at = placeOf(event);
    if (press && Math.hypot(at.x - press.at.x, at.y - press.at.y) > TAP_MOVE_PX) press.dragged = true;
    if (event.pointerType !== 'touch') {
      mouse = at;
      if (!held) draw();
    } else if (press?.dragged) {
      hold(held ? nearestInPlot(at, held) : at);
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (!event.isPrimary || !press) return;
    const { onHeld, dragged } = press;
    press = null;
    if (dragged) return;
    if (onHeld) letGo();
    else if (event.pointerType !== 'touch') hold(placeOf(event));
  };

  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return;
    mouse = null;
    if (!held) draw();
  };

  // The browser takes over a touch to scroll the page. The finger did not mean to pick a point.
  const onPointerCancel = () => {
    if (!press) return;
    held = press.before;
    press = null;
    draw();
  };

  // A touch that scrolls the page ends without a pointerup, so scrolling doesn't let go.
  const onPointerUpAnywhere = (event: PointerEvent) => {
    if (held && !(event.target instanceof Node && container.contains(event.target))) letGo();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // An open dialog hides the page behind it from assistive technology. Escape is then meant for the dialog.
    if (!held || event.key !== 'Escape' || container.closest('[aria-hidden="true"]')) return;
    // Keeps a dialog around the chart open.
    event.stopPropagation();
    letGo();
  };

  const onAxisPointer = (event: unknown) => {
    shownTime = zAxisPointerEvent.safeParse(event).data?.axesInfo[0]?.value ?? null;
  };

  const onRendered = () => {
    // Moving the marker line renders the chart too. Only a moved time axis needs another look, or this would never end.
    const axisPx = Number(instance.convertToPixel({ xAxisIndex: 0 }, 0));
    if (axisPx === drawnAxisPx) return;
    drawnAxisPx = axisPx;
    if (held || mouse) draw();
  };

  const { signal } = listeners;
  // The finger picks points sideways. Up and down still scrolls the page.
  container.style.touchAction = 'pan-y pinch-zoom';
  container.addEventListener('pointerdown', onPointerDown, { signal });
  container.addEventListener('pointermove', onPointerMove, { signal });
  container.addEventListener('pointerup', onPointerUp, { signal });
  container.addEventListener('pointerleave', onPointerLeave, { signal });
  container.addEventListener('pointercancel', onPointerCancel, { signal });
  document.addEventListener('pointerup', onPointerUpAnywhere, { capture: true, signal });
  window.addEventListener('keydown', onKeyDown, { capture: true, signal });
  instance.on('updateAxisPointer', onAxisPointer);
  instance.on('rendered', onRendered);

  return {
    /** Moves a held tooltip along after the canvas was moved. */
    slid: () => {
      if (held) container.style.setProperty('--chart-tooltip-shift', `${shiftPx() - heldShiftPx}px`);
    },
    detach: () => {
      listeners.abort();
      if (instance.isDisposed()) return;
      instance.off('updateAxisPointer', onAxisPointer);
      instance.off('rendered', onRendered);
    },
  };
}
