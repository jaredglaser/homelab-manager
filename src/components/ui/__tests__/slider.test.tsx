import { describe, it, expect, mock, spyOn } from 'bun:test';
import { render, screen, fireEvent } from '@testing-library/react';
import { Slider } from '@/components/ui/slider';

describe('Slider', () => {
  it('renders a slider with the given value', () => {
    render(<Slider value={500} onValueChange={() => {}} min={100} max={60000} aria-label="interval" />);
    const slider = screen.getByRole('slider');
    expect(slider.getAttribute('aria-valuenow')).toBe('500');
  });

  it('snaps keyboard changes to the nearest mark', () => {
    const onValueChange = mock(() => {});
    render(
      <Slider
        value={1000}
        onValueChange={onValueChange}
        min={100}
        max={60000}
        marks={[100, 250, 500, 1000, 2000, 5000]}
        aria-label="interval"
      />,
    );
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(onValueChange).toHaveBeenCalled();
    const reported = (onValueChange.mock.calls[0] as unknown[])[0];
    expect([100, 250, 500, 1000, 2000, 5000]).toContain(reported as number);
  });

  it('marks the control disabled when asked', () => {
    render(<Slider value={24} onValueChange={() => {}} min={1} max={168} disabled aria-label="raw" />);
    const slider = screen.getByRole('slider');
    expect(slider.hasAttribute('disabled')).toBe(true);
    expect(slider.closest('[data-slot="slider"]')?.hasAttribute('data-disabled')).toBe(true);
  });

  it('leaves the control enabled by default', () => {
    render(<Slider value={24} onValueChange={() => {}} min={1} max={168} aria-label="raw" />);
    expect(screen.getByRole('slider').hasAttribute('disabled')).toBe(false);
  });

  it('passes values through unchanged without marks', () => {
    const onValueChange = mock(() => {});
    render(<Slider value={10} onValueChange={onValueChange} min={0} max={100} aria-label="plain" />);
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'ArrowRight' });
    expect(onValueChange).toHaveBeenCalledWith(11);
  });

  describe('with a finger', () => {
    const press = { pointerId: 1, pointerType: 'touch', button: 0, buttons: 1, clientX: 50, clientY: 10 };

    function pressSlider() {
      const onValueChange = mock<(value: number) => void>(() => {});
      render(<Slider value={10} onValueChange={onValueChange} min={0} max={100} aria-label="plain" />);
      const control = screen.getByRole('slider').closest('[data-slot="slider"]')?.firstElementChild;
      if (!(control instanceof HTMLElement)) throw new Error('the slider has no control');
      spyOn(control, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
      fireEvent.pointerDown(control, press);
      return { control, onValueChange };
    }

    it('sets the value of a tap when the finger leaves', () => {
      const { control, onValueChange } = pressSlider();
      expect(onValueChange).not.toHaveBeenCalled();
      fireEvent.pointerUp(control, press);
      expect(onValueChange.mock.calls).toEqual([[50]]);
    });

    it('follows a finger that moves sideways', () => {
      const { control, onValueChange } = pressSlider();
      fireEvent.pointerMove(control, { ...press, clientX: 70, clientY: 15 });
      expect(onValueChange.mock.calls).toEqual([[70]]);
    });

    it('keeps the value when the finger moves up or down', () => {
      const { control, onValueChange } = pressSlider();
      const swiped = { ...press, clientX: 60, clientY: 90 };
      fireEvent.pointerMove(control, swiped);
      fireEvent.pointerUp(control, swiped);
      expect(onValueChange).not.toHaveBeenCalled();
    });

    it('keeps the value when a swipe up starts a little sideways', () => {
      const { control, onValueChange } = pressSlider();
      fireEvent.pointerMove(control, { ...press, clientX: 60, clientY: 7 });
      const swiped = { ...press, clientX: 60, clientY: -90 };
      fireEvent.pointerMove(control, swiped);
      fireEvent.pointerUp(control, swiped);
      expect(onValueChange).not.toHaveBeenCalled();
    });

    it('keeps the value when a second finger joins a swipe and leaves first', () => {
      const { control, onValueChange } = pressSlider();
      const second = { ...press, pointerId: 2, isPrimary: false, clientX: 90 };
      fireEvent.pointerMove(control, { ...press, clientY: 40 });
      fireEvent.pointerDown(control, second);
      fireEvent.pointerUp(control, second);
      fireEvent.pointerMove(control, { ...press, clientX: 80, clientY: 90 });
      fireEvent.pointerUp(control, { ...press, clientX: 80, clientY: 90 });
      expect(onValueChange).not.toHaveBeenCalled();
    });

    it('stops following a finger that the browser takes for scrolling', () => {
      const { control, onValueChange } = pressSlider();
      const moved = { ...press, clientX: 60 };
      fireEvent.pointerMove(control, moved);
      fireEvent.pointerCancel(control, moved);
      const calls = onValueChange.mock.calls.length;
      fireEvent.touchStart(control, { changedTouches: [{ identifier: 1, clientX: 60, clientY: 10 }] });
      fireEvent.touchMove(control, { changedTouches: [{ identifier: 1, clientX: 90, clientY: 90 }] });
      expect(onValueChange.mock.calls).toHaveLength(calls);
    });
  });
});
