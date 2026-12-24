import { describe, it, expect } from 'bun:test';
import { render, screen, within } from '@testing-library/react';
import { Stepper } from '@/components/ui/stepper';

const STEPS = ['Host', 'Compose file', 'Configuration', 'Verify connection'];

describe('Stepper', () => {
  it('lists every step in order and marks only the active one as the current step', () => {
    render(<Stepper steps={STEPS} activeStep={1} />);
    expect(screen.getByRole('list').getAttribute('role')).toBe('list');
    const items = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(items.map((item) => item.querySelector('[data-slot="stepper-label"]')?.textContent)).toEqual(STEPS);
    expect(items.map((item) => item.getAttribute('aria-current'))).toEqual([null, 'step', null, null]);
  });

  it('shows a check for each completed step and the number for the rest', () => {
    render(<Stepper steps={STEPS} activeStep={2} />);
    const indicators = Array.from(document.querySelectorAll('[data-slot="stepper-indicator"]'));
    expect(indicators.map((indicator) => indicator.querySelector('svg') !== null)).toEqual([true, true, false, false]);
    expect(indicators.map((indicator) => indicator.textContent)).toEqual(['', '', '3', '4']);
  });

  it('names the current step and its position in one line', () => {
    const view = render(<Stepper steps={STEPS} activeStep={1} />);
    const current = () => document.querySelector('[data-slot="stepper-current"]')?.textContent;
    expect(current()).toBe('Step 2 of 4: Compose file');
    view.rerender(<Stepper steps={STEPS} activeStep={3} />);
    expect(current()).toBe('Step 4 of 4: Verify connection');
  });
});
