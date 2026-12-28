import { describe, it, expect } from 'bun:test';
import { render, screen } from '@testing-library/react';
import DeniedPage from '@/components/auth/DeniedPage';
import { NO_ACCESS_COPY } from '@/lib/errors/sign-in-failure-copy';

describe('DeniedPage', () => {
  it('says that no group gives access and what to check', () => {
    render(<DeniedPage />);
    expect(screen.getByRole('heading', { name: "You don't have access to this application" })).toBeDefined();
    expect(screen.getByText(NO_ACCESS_COPY)).toBeDefined();
  });

  it('starts a sign-in that makes the provider ask for the account', () => {
    render(<DeniedPage />);
    const link = screen.getByRole('link', { name: 'Sign in with another account' });
    expect(link.getAttribute('href')).toBe('/api/auth/login?prompt=login%20select_account');
  });
});
