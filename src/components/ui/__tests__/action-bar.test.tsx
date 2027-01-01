import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen } from '@testing-library/react';
import { ActionBar, type BarAction } from '@/components/ui/action-bar';
import { seedSession } from '@/lib/test/session';

const originalMatchMedia = window.matchMedia;

/** happy-dom can't read a query such as `(width < 40rem)`, so the test answers the two that the bar asks. */
function hold(device: 'computer' | 'portrait phone' | 'landscape phone') {
  const answer = (query: string) => (query.includes('>=') ? device === 'landscape phone' : device !== 'computer');
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({ matches: answer(query), addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
}

const onRemove = mock(() => undefined);
const actions: BarAction[] = [
  { label: 'Run', look: 'main', icon: null, onClick: () => undefined },
  { label: 'Refresh', look: 'normal', icon: null, inMenuOn: 'landscape-mobile', onClick: () => undefined },
  { label: 'Remove', look: 'danger', icon: null, inMenuOn: 'mobile', apart: true, onClick: onRemove },
];
const bar = (props: { disabled?: boolean } = {}) => <ActionBar actions={actions} requires="write" disabled={false} status="Something runs" {...props} />;
const labels = () => screen.getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'));
const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More actions' }));

describe('ActionBar', () => {
  beforeEach(() => {
    seedSession('admin');
    onRemove.mockClear();
  });

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia });
  });

  it.each([
    ['computer', ['Run', 'Refresh', 'Remove']],
    ['portrait phone', ['Run', 'Refresh', 'More actions']],
    ['landscape phone', ['Run', 'More actions']],
  ] as const)('shows the actions that fit on a %s', (device, shown) => {
    hold(device);
    render(bar());
    expect(labels()).toEqual([...shown]);
  });

  it('runs an action from the menu and closes the menu', async () => {
    hold('portrait phone');
    render(bar());
    openMenu();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'More actions' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('moves the status into the menu on a phone in landscape', async () => {
    hold('landscape phone');
    render(bar());
    expect(screen.queryByRole('status')).toBeNull();
    openMenu();
    expect((await screen.findByRole('status')).textContent).toBe('Something runs');
  });

  it('keeps the menu usable while the actions are off', async () => {
    hold('portrait phone');
    render(bar({ disabled: true }));
    openMenu();
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'Remove' })).disabled).toBe(true);
  });
});
