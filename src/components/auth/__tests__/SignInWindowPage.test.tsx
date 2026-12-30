import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from 'bun:test';
import { render, screen } from '@testing-library/react';
import SignInWindowPage from '@/components/auth/SignInWindowPage';
import { isMarkedSignInWindow, markSignInWindow } from '@/lib/auth/sign-in-window';
import { Route as IndexRoute } from '@/routes/index';

let replace: Mock<typeof window.location.replace>;
let close: Mock<typeof window.close>;

beforeEach(() => {
  sessionStorage.clear();
  replace = spyOn(window.location, 'replace').mockImplementation(() => {});
  close = spyOn(window, 'close').mockImplementation(() => {});
});
afterEach(() => {
  replace.mockRestore();
  close.mockRestore();
});

function pathAfterSignIn(): unknown {
  try {
    (IndexRoute.options.beforeLoad as () => void)();
  } catch (redirect) {
    return (redirect as { options: { to: string } }).options.to;
  }
  return null;
}

describe('sign-in window', () => {
  it('marks the window and goes to the sign-in provider', () => {
    render(<SignInWindowPage signedIn={false} />);
    expect(replace).toHaveBeenCalledWith('/api/auth/login');
    expect(isMarkedSignInWindow()).toBe(true);
    expect(close).not.toHaveBeenCalled();
  });

  it('closes after the sign-in, and says so for a browser that keeps it open', () => {
    markSignInWindow();
    render(<SignInWindowPage signedIn />);
    expect(close).toHaveBeenCalled();
    expect(isMarkedSignInWindow()).toBe(false);
    expect(screen.getByText('Close this window to go back to your changes.')).toBeDefined();
    expect(replace).not.toHaveBeenCalled();
  });

  it('a finished sign-in leads to the closing page only in a marked window', () => {
    expect(pathAfterSignIn()).toBe('/docker');
    markSignInWindow();
    expect(pathAfterSignIn()).toBe('/sign-in-window');
  });
});
