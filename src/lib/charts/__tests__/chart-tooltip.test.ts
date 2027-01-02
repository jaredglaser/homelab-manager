import { afterEach, describe, expect, it, mock } from 'bun:test';
import type { ECharts } from 'echarts';
import { attachChartTooltip } from '../chart-tooltip';

const LEFT = 40;
const TOP = 300;
const WIDTH = 600;
const HIDDEN_LEFT = 20;

interface Action { currTrigger?: string; x?: number; axesInfo?: { value: number }[] }

/** A chart 600 px wide with a data point every 10 px. Time 0 is at its left end, and 1 px is 1 ms until `scroll`. */
function setup({ empty = false } = {}) {
  const container = document.createElement('div');
  document.body.append(container);
  container.getBoundingClientRect = () => new DOMRect(LEFT, TOP, WIDTH, 200);
  let scrolled = 0;
  let shift = 0;
  let shown: { time: number; x?: number } | null = null;
  const handlers: Partial<Record<string, (event?: unknown) => void>> = {};
  const dispatchAction = mock(({ currTrigger, x, axesInfo }: Action) => {
    const time = currTrigger === 'leave' || empty || !axesInfo ? null : Math.round(axesInfo[0].value / 10) * 10;
    shown = time === null ? null : { time, x };
    handlers.updateAxisPointer?.({ axesInfo: time === null ? [] : [{ value: time }] });
  });
  const instance = {
    getDom: () => container,
    isDisposed: () => false,
    containPixel: (_finder: unknown, [x, y]: [number, number]) => x >= 0 && x <= WIDTH && y >= 0 && y <= 150,
    convertToPixel: (_finder: unknown, time: number) => time - scrolled,
    convertFromPixel: (_finder: unknown, px: number) => px + scrolled,
    dispatchAction,
    on: (event: string, handler: (event?: unknown) => void) => { handlers[event] = handler; },
    off: (event: string) => { handlers[event] = () => {}; },
  };
  const tooltip = attachChartTooltip(instance as unknown as ECharts, { shiftPx: () => shift, hiddenLeftPx: HIDDEN_LEFT });
  const send = (pointerType: string) => (type: string, x = 0, y = 50, target: Element = container) => {
    target.dispatchEvent(new PointerEvent(type, {
      pointerType, clientX: LEFT + x, clientY: TOP + y, isPrimary: true, button: 0, bubbles: type !== 'pointerleave',
    }));
  };
  const press = (pointerType: string) => (x: number, y?: number, target?: Element) => {
    send(pointerType)('pointerdown', x, y, target);
    send(pointerType)('pointerup', x, y, target);
  };
  return {
    container,
    dispatchAction,
    detach: tooltip.detach,
    mouse: send('mouse'),
    touch: send('touch'),
    click: press('mouse'),
    tap: press('touch'),
    time: () => shown?.time ?? null,
    x: () => shown?.x,
    isHeld: () => container.hasAttribute('data-tooltip-held'),
    /** Draws the chart again, moved to the left by `px`. */
    scroll: (px: number) => { scrolled += px; shift = 0; handlers.rendered?.(); },
    redraw: () => { handlers.rendered?.(); },
    slide: (px: number) => { shift = px; tooltip.slid(); },
    tooltipShift: () => container.style.getPropertyValue('--chart-tooltip-shift'),
  };
}

describe('attachChartTooltip', () => {
  let detach = () => {};
  const start = (options?: Parameters<typeof setup>[0]) => {
    const chart = setup(options);
    detach = chart.detach;
    return chart;
  };
  afterEach(() => {
    detach();
    document.body.replaceChildren();
  });

  it('shows the point under a resting mouse after each redraw', () => {
    const { mouse, scroll, time, x, isHeld } = start();
    mouse('pointermove', 200);
    expect(time()).toBe(200);
    scroll(30);
    expect(time()).toBe(230);
    expect(x()).toBe(200);
    expect(isHeld()).toBe(false);
  });

  it('takes the shift of the canvas into account', () => {
    const { mouse, slide, time, x } = start();
    slide(-20);
    mouse('pointermove', 200);
    expect(time()).toBe(220);
    expect(x()).toBe(200);
  });

  it('closes when the mouse leaves, or is over the hidden part or the time labels', () => {
    const { mouse, time } = start();
    const places: [string, number, number][] = [['pointerleave', 200, 50], ['pointermove', HIDDEN_LEFT - 5, 50], ['pointermove', 200, 180]];
    for (const [type, x, y] of places) {
      mouse('pointermove', 200);
      expect(time()).toBe(200);
      mouse(type, x, y);
      expect(time()).toBeNull();
    }
  });

  it('ignores a redraw that did not move the time axis, such as the one it causes', () => {
    const { mouse, redraw, scroll, dispatchAction } = start();
    mouse('pointermove', 200);
    scroll(30);
    const calls = dispatchAction.mock.calls.length;
    redraw();
    expect(dispatchAction).toHaveBeenCalledTimes(calls);
  });

  for (const kind of ['tap', 'click'] as const) {
    it(`a ${kind} holds its point while the chart moves`, () => {
      const chart = start();
      chart[kind](203);
      expect(chart.time()).toBe(200);
      expect(chart.x()).toBe(200);
      chart.slide(-4);
      expect(chart.tooltipShift()).toBe('-4px');
      chart.scroll(30);
      expect(chart.time()).toBe(200);
      expect(chart.x()).toBe(170);
      expect(chart.tooltipShift()).toBe('0px');
      expect(chart.isHeld()).toBe(true);
    });

    it(`a ${kind} on another point holds that one, and on the held point lets go`, () => {
      const chart = start();
      chart[kind](200);
      chart[kind](300);
      expect(chart.time()).toBe(300);
      chart[kind](303);
      expect(chart.isHeld()).toBe(false);
    });
  }

  it('a held point stays when the mouse moves on or leaves', () => {
    const { click, mouse, time } = start();
    click(200);
    mouse('pointermove', 400);
    expect(time()).toBe(200);
    mouse('pointerleave');
    expect(time()).toBe(200);
  });

  it('shows what is under the mouse again after letting go', () => {
    const { click, mouse, time } = start();
    click(200);
    mouse('pointermove', 400);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(time()).toBe(400);
  });

  it('lets go once the point is no longer on the visible part of the chart', () => {
    const { tap, scroll, time, isHeld } = start();
    tap(200);
    scroll(170);
    expect(time()).toBe(200);
    scroll(15);
    expect(time()).toBeNull();
    expect(isHeld()).toBe(false);
  });

  it('lets go after a tap elsewhere on the page, but not after one that scrolls it', () => {
    const { tap, touch, isHeld } = start();
    const other = document.createElement('button');
    document.body.append(other);
    tap(200);
    touch('pointerdown', 0, 0, other);
    touch('pointercancel', 0, 0, other);
    expect(isHeld()).toBe(true);
    tap(0, 0, other);
    expect(isHeld()).toBe(false);
  });

  it('Escape reaches nothing else while a point is held, so a dialog around the chart stays open', () => {
    const { tap, isHeld } = start();
    const onKeyDown = mock(() => {});
    document.addEventListener('keydown', onKeyDown);
    const escape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    try {
      tap(200);
      escape();
      expect(isHeld()).toBe(false);
      expect(onKeyDown).not.toHaveBeenCalled();
      escape();
      expect(onKeyDown).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', onKeyDown);
    }
  });

  it('a finger that moves picks points, and the last one is held', () => {
    const { touch, time, isHeld } = start();
    touch('pointerdown', 200);
    touch('pointermove', 260);
    expect(time()).toBe(260);
    touch('pointermove', 320);
    touch('pointerup', 320);
    touch('pointerleave', 320);
    expect(time()).toBe(320);
    expect(isHeld()).toBe(true);
  });

  it('a finger that slides off the chart keeps picking the nearest point', () => {
    const { touch, time, isHeld } = start();
    touch('pointerdown', 200);
    for (const [x, y, nearest] of [[260, -40, 260], [300, 190, 300], [WIDTH + 30, 190, WIDTH], [-30, 50, HIDDEN_LEFT]]) {
      touch('pointermove', x, y);
      expect(time()).toBe(nearest);
    }
    touch('pointerup', -30);
    expect(time()).toBe(HIDDEN_LEFT);
    expect(isHeld()).toBe(true);
  });

  it('a finger that slides off the right end of a moved canvas picks its newest point', () => {
    const { touch, slide, time, isHeld } = start();
    slide(-20);
    touch('pointerdown', 400);
    touch('pointermove', WIDTH + 30);
    expect(time()).toBe(WIDTH);
    expect(isHeld()).toBe(true);
  });

  it('a second tap may miss the held point by more than a second click', () => {
    const chart = start();
    chart.tap(200);
    chart.tap(212);
    expect(chart.isHeld()).toBe(false);
    chart.click(200);
    chart.click(212);
    expect(chart.time()).toBe(210);
  });

  it('leaves Escape to a dialog in front of the chart', () => {
    const { tap, container, isHeld } = start();
    const onKeyDown = mock(() => {});
    const dialog = document.createElement('div');
    dialog.addEventListener('keydown', onKeyDown);
    document.body.append(dialog);
    tap(200);
    container.setAttribute('aria-hidden', 'true');
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(isHeld()).toBe(true);
  });

  it('keeps the earlier point when the touch turns out to scroll the page', () => {
    const { tap, touch, time } = start();
    tap(200);
    touch('pointerdown', 300);
    expect(time()).toBe(300);
    touch('pointercancel', 300);
    expect(time()).toBe(200);
  });

  it('holds nothing in a chart without values', () => {
    const { tap, isHeld } = start({ empty: true });
    tap(200);
    expect(isHeld()).toBe(false);
  });

  it('a second finger, another mouse button or a mouse drag holds nothing', () => {
    const { container, mouse, isHeld } = start();
    for (const init of [{ isPrimary: false }, { isPrimary: true, button: 2 }]) {
      for (const type of ['pointerdown', 'pointerup']) {
        container.dispatchEvent(new PointerEvent(type, { clientX: LEFT + 200, clientY: TOP + 50, pointerType: 'mouse', ...init }));
      }
    }
    mouse('pointerdown', 200);
    mouse('pointermove', 260);
    mouse('pointerup', 260);
    expect(isHeld()).toBe(false);
  });
});
