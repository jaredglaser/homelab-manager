import { describe, it, expect } from 'bun:test';
import { render, screen } from '@testing-library/react';
import LoginPage from '@/components/auth/LoginPage';
import { SIGN_IN_FAILURE_REASONS } from '@/lib/auth/sign-in-failure';
import { SIGN_IN_FAILURE_COPY } from '@/lib/errors/sign-in-failure-copy';
import { loginSearchSchema } from '@/routes/login';

describe('LoginPage', () => {
  it('renders the app name heading', () => {
    render(<LoginPage />);
    expect(screen.getByText('Homelab Manager')).toBeDefined();
  });

  it('renders a Sign in link pointing to /api/auth/login', () => {
    render(<LoginPage />);
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect(link).toBeDefined();
    expect((link as HTMLAnchorElement).getAttribute('href')).toBe('/api/auth/login');
  });

  it('includes prompt param in sign-in link when provided', () => {
    render(<LoginPage prompt="login" />);
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect((link as HTMLAnchorElement).getAttribute('href')).toBe('/api/auth/login?prompt=login');
  });

  it('shows no failure before a sign-in was tried', () => {
    render(<LoginPage />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([...SIGN_IN_FAILURE_REASONS])('shows the text for %s, with the way to sign in', (failure) => {
    render(<LoginPage failure={failure} />);
    expect(screen.getByRole('alert').textContent).toBe(SIGN_IN_FAILURE_COPY[failure].replaceAll('`', ''));
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeDefined();
  });
});

describe('the search part of the sign-in page', () => {
  it.each([...SIGN_IN_FAILURE_REASONS])('keeps our own reason %s', (error) => {
    expect(loginSearchSchema.parse({ error }).error).toBe(error);
  });

  it('reads any made-up reason as any other cause', () => {
    for (const error of ['Call 0800 123', '<b>hi</b>', '', 1, null, ['client_refused'], { a: 1 }, 'constructor']) {
      expect(loginSearchSchema.parse({ error }).error).toBe('unexpected');
    }
  });

  it('has no reason and no prompt when the link has none, or a prompt that is no text', () => {
    const none = loginSearchSchema.parse({});
    expect(none.error).toBeUndefined();
    expect(none.prompt).toBeUndefined();
    expect(loginSearchSchema.parse({ prompt: 1 }).prompt).toBeUndefined();
  });
});
