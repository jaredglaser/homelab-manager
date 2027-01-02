import { useRef, type PointerEvent } from 'react';
import { Slider as SliderPrimitive } from '@base-ui/react/slider';
import { cn } from '@/lib/utils/cn';

interface SliderProps {
  value: number;
  onValueChange: (value: number) => void;
  min: number;
  max: number;
  /**
   * Snap-only values: the thumb can only land on these values. When omitted
   * the slider moves in steps of 1.
   */
  marks?: number[];
  disabled?: boolean;
  'aria-label'?: string;
  className?: string;
}

/** What a finger on the slider is doing. Until that is clear, the value it points at is only remembered. */
interface TouchGesture {
  pointerId: number;
  kind: 'undecided' | 'drag' | 'scroll';
  x: number;
  y: number;
  pressedValue: number | null;
}

/** A finger that moves less than this is tapping. A thumb that swipes up in an arc first moves about 10 px sideways. */
const TAP_MOVE_PX = 16;

function snapToMark(value: number, marks: number[]): number {
  let nearest = marks[0];
  for (const mark of marks) {
    if (Math.abs(mark - value) < Math.abs(nearest - value)) nearest = mark;
  }
  return nearest;
}

function Slider({ value, onValueChange, min, max, marks, disabled, className, ...props }: Readonly<SliderProps>) {
  const touch = useRef<TouchGesture | null>(null);

  const change = (next: number) => onValueChange(marks && marks.length > 0 ? snapToMark(next, marks) : next);

  const handleChange = (next: number, { reason }: SliderPrimitive.Root.ChangeEventDetails) => {
    const fromPress = reason === 'track-press' || reason === 'drag';
    if (fromPress && touch.current && touch.current.kind !== 'drag') touch.current.pressedValue = next;
    else change(next);
  };

  const handlePointerDown = (event: PointerEvent) => {
    const isSecondFinger = touch.current !== null && !event.isPrimary;
    if (isSecondFinger) return;
    const { pointerId, clientX: x, clientY: y } = event;
    touch.current = event.pointerType === 'mouse' ? null : { pointerId, kind: 'undecided', x, y, pressedValue: null };
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (touch.current?.pointerId !== event.pointerId || touch.current.kind !== 'undecided') return;
    const sideways = Math.abs(event.clientX - touch.current.x);
    const upOrDown = Math.abs(event.clientY - touch.current.y);
    if (Math.max(sideways, upOrDown) >= TAP_MOVE_PX) touch.current.kind = sideways > upOrDown ? 'drag' : 'scroll';
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (touch.current?.pointerId !== event.pointerId) return;
    if (touch.current.kind === 'undecided' && touch.current.pressedValue !== null) change(touch.current.pressedValue);
    touch.current = null;
  };

  // The browser cancels the pointer when it starts to scroll. Base UI goes on following the finger after that.
  const handlePointerCancel = (event: PointerEvent) => {
    if (touch.current?.pointerId === event.pointerId) touch.current.kind = 'scroll';
  };

  return (
    <SliderPrimitive.Root
      data-slot="slider"
      value={value}
      onValueChange={handleChange}
      min={min}
      max={max}
      disabled={disabled}
      className={cn('w-full', disabled && 'opacity-50', className)}
      {...props}
    >
      <SliderPrimitive.Control
        className="flex w-full touch-pan-y items-center py-2 select-none"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        <SliderPrimitive.Track className="bg-primary/30 relative h-1 w-full rounded-full select-none">
          <SliderPrimitive.Indicator className="bg-primary rounded-full select-none" />
          <SliderPrimitive.Thumb
            data-slot="slider-thumb"
            className="bg-primary size-5 rounded-full shadow outline-none transition-shadow select-none focus-visible:ring-4 focus-visible:ring-primary/30 hover:ring-4 hover:ring-primary/15"
          />
        </SliderPrimitive.Track>
      </SliderPrimitive.Control>
    </SliderPrimitive.Root>
  );
}

export { Slider };
