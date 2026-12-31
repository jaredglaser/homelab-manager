import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SignInAgainDialog from '@/components/auth/SignInAgainDialog';

const discard = mock(() => {});
let open: Mock<typeof window.open>;

beforeEach(() => {
  discard.mockClear();
  open = spyOn(window, 'open');
  render(<SignInAgainDialog open onDiscard={discard} />);
});
afterEach(() => { open.mockRestore(); });

/** @returns whether the browser would still follow the link */
function clickSignIn(): boolean {
  const link = screen.getByRole('link', { name: 'Sign in' });
  const click = createEvent.click(link);
  fireEvent(link, click);
  return !click.defaultPrevented;
}

describe('SignInAgainDialog', () => {
  it('opens the sign-in in a window and brings it to the front', () => {
    const focus = mock(() => {});
    open.mockReturnValue({ focus } as unknown as Window);
    expect(clickSignIn()).toBe(false);
    expect(open.mock.calls[0]?.[0]).toBe('/sign-in-window');
    expect(focus).toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
  });

  it('lets the link open a tab when the browser blocks the window', () => {
    open.mockReturnValue(null);
    expect(clickSignIn()).toBe(true);
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect(link.getAttribute('href')).toBe('/sign-in-window');
    expect(link.getAttribute('target')).toBeTruthy();
  });

  it('starts with the focus on Sign in, so Enter never discards, and stays open on Escape', async () => {
    const link = screen.getByRole('link', { name: 'Sign in' });
    await waitFor(() => expect(document.activeElement === link).toBe(true));
    fireEvent.keyDown(link, { key: 'Escape' });
    expect(screen.getByRole('alertdialog', { name: 'Your sign-in has ended' })).toBeDefined();
    expect(discard).not.toHaveBeenCalled();
  });
});
