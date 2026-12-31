import { memo, useEffect, useRef } from 'react';
import { resolveChartColors } from '@/lib/charts/css-vars';
import { calculateCleanYAxis } from '@/lib/charts/y-axis';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { useVisibleRAF } from '@/hooks/useVisibleRAF';

interface TimeSeriesPoint {
  timestamp: number;
  value: number;
}

interface SparklineCanvasProps {
  data: TimeSeriesPoint[];
  color: string;
  height?: number;
  width?: number;
  className?: string;
}

const PADDING = 2;
// Drawable window: right edge is always Date.now(), points older than this
// render off-screen to the left. The sparkline accumulator store derives its
// seed gate from it.
export const SPARKLINE_TIME_WINDOW_MS = 30000;
const MAX_DECAY = 0.97;
const MAX_POINTS = 128; // Pre-allocated buffer ceiling (well above the ~35 points we expect)
const DOT_RADIUS = 2;
const DOT_BASE_OPACITY = 0.45;
const DOT_FLASH_OPACITY = 0.9;
const DOT_FLASH_MS = 600;

export default memo(function SparklineCanvas({
  data,
  color,
  height = 24,
  width = 60,
  className,
}: SparklineCanvasProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const smoothMaxRef = useRef(0);
  const dataRef = useRef(data);
  const lineColorRef = useRef('');
  const areaStartColorRef = useRef('');
  const areaEndColorRef = useRef('');
  const rightEdgeTimeRef = useRef(0);
  const hiddenRef = useRef(false);
  const sampleArrivedRef = useRef(0);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  // Pre-allocated buffers, written into every draw, never replaced
  const pointsXRef = useRef(new Float64Array(MAX_POINTS));
  const pointsYRef = useRef(new Float64Array(MAX_POINTS));

  // Cached gradient - only recreated when colors or dimensions change
  const gradientRef = useRef<CanvasGradient | null>(null);
  const gradientCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  const drawWidth = width - PADDING * 2;
  const drawHeight = height - PADDING * 2;

  const drawNow = () => {
    const ctx = gradientCtxRef.current;
    if (!ctx) return;

    ctx.clearRect(0, 0, width, height);

    const currentData = dataRef.current;
    const max = smoothMaxRef.current;
    const len = currentData.length;
    const pxBuf = pointsXRef.current;
    const pyBuf = pointsYRef.current;

    if (len === 0 || rightEdgeTimeRef.current === 0) {
      return;
    }

    // Time window calculation, inlined to avoid closure allocation
    const timeNow = Date.now();
    const leftEdgeTime = timeNow - SPARKLINE_TIME_WINDOW_MS;
    const timeScale = drawWidth / SPARKLINE_TIME_WINDOW_MS;

    // Write x/y coordinates into pre-allocated buffers (zero allocation)
    const count = Math.min(len, MAX_POINTS);
    for (let i = 0; i < count; i++) {
      const d = currentData[i];
      pxBuf[i] = PADDING + (d.timestamp - leftEdgeTime) * timeScale;
      pyBuf[i] = PADDING + drawHeight - (d.value / max) * drawHeight;
    }

    const bottom = height - PADDING;

    // Draw gradient area
    ctx.beginPath();
    ctx.moveTo(pxBuf[0], pyBuf[0]);
    for (let i = 1; i < count; i++) {
      ctx.lineTo(pxBuf[i], pyBuf[i]);
    }
    ctx.lineTo(pxBuf[count - 1], bottom);
    ctx.lineTo(pxBuf[0], bottom);
    ctx.closePath();
    if (gradientRef.current) {
      ctx.fillStyle = gradientRef.current;
      ctx.fill();
    }

    // Draw line
    ctx.beginPath();
    ctx.moveTo(pxBuf[0], pyBuf[0]);
    for (let i = 1; i < count; i++) {
      ctx.lineTo(pxBuf[i], pyBuf[i]);
    }

    ctx.strokeStyle = lineColorRef.current;
    ctx.lineWidth = 1.5;
    ctx.stroke();

    const flash = Math.max(0, 1 - (timeNow - sampleArrivedRef.current) / DOT_FLASH_MS) ** 2;
    ctx.globalAlpha = DOT_BASE_OPACITY + (DOT_FLASH_OPACITY - DOT_BASE_OPACITY) * flash;
    ctx.fillStyle = lineColorRef.current;
    ctx.beginPath();
    ctx.arc(pxBuf[count - 1], pyBuf[count - 1], DOT_RADIUS, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
  };
  const drawRef = useRef(drawNow);
  drawRef.current = drawNow;

  // Resolve colors and rebuild gradient when color or height changes
  useEffect(() => {
    const colors = resolveChartColors(color);
    lineColorRef.current = colors.line;
    areaStartColorRef.current = colors.areaStart;
    areaEndColorRef.current = colors.areaEnd;

    // Rebuild cached gradient, skip if CSS vars unresolved
    const ctx = gradientCtxRef.current;
    if (ctx && areaStartColorRef.current && areaEndColorRef.current) {
      const gradient = ctx.createLinearGradient(0, PADDING, 0, height - PADDING);
      gradient.addColorStop(0, areaStartColorRef.current);
      gradient.addColorStop(1, areaEndColorRef.current);
      gradientRef.current = gradient;
    }
  }, [color, height]);

  // Canvas setup (DPR scaling, gradient initialization). Runs once per
  // width/height change, redrawing at the end so the bitmap wipe from the
  // canvas resize never leaves a blank sparkline until the next sample.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    // Store ctx ref so the color-change and data-change effects can use it
    gradientCtxRef.current = ctx;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.scale(dpr, dpr);

    // Build initial gradient, guarding against empty color refs (CSS vars may not yet be resolved)
    if (areaStartColorRef.current && areaEndColorRef.current) {
      const gradient = ctx.createLinearGradient(0, PADDING, 0, height - PADDING);
      gradient.addColorStop(0, areaStartColorRef.current);
      gradient.addColorStop(1, areaEndColorRef.current);
      gradientRef.current = gradient;
    }

    if (!hiddenRef.current) drawRef.current();

    return () => {
      gradientCtxRef.current = null;
      gradientRef.current = null;
    };
  }, [width, height]);

  useEffect(() => {
    dataRef.current = data;
    sampleArrivedRef.current = Date.now();

    if (data.length > 0) {
      rightEdgeTimeRef.current = data[data.length - 1].timestamp;

      // Stable max with decay - use same y-axis scaling as ECharts for consistent visual representation
      let rawMax = 0;
      for (const point of data) {
        if (point.value > rawMax) rawMax = point.value;
      }
      const { max: niceMax } = calculateCleanYAxis(rawMax, 'linear');
      smoothMaxRef.current =
        smoothMaxRef.current === 0
          ? niceMax
          : Math.max(niceMax, smoothMaxRef.current * MAX_DECAY);
    }

    if (hiddenRef.current) return;
    drawRef.current();
  }, [data]);

  // The IO never reporting leaves hiddenRef false, so a never-observed
  // sparkline keeps drawing instead of freezing.
  useVisibleRAF(wrapperRef, reducedMotion ? undefined : () => { drawRef.current(); }, (active) => {
    hiddenRef.current = !active;
    if (active) drawRef.current();
  });

  return (
    <div ref={wrapperRef} className={`relative shrink-0 ${className ?? ''}`} style={{ contain: 'strict', height, width }}>
      <canvas ref={canvasRef} style={{ width, height, display: 'block' }} />
    </div>
  );
});
