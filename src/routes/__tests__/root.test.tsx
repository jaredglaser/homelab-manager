import { describe, expect, it, mock } from 'bun:test';
import { render, screen } from '@testing-library/react';
import type * as Router from '@tanstack/react-router';
import { mockModule } from '@/lib/test/mock-module';

let pathname = '/';
await mock.module('@/components/AppShell', () => ({ default: () => <div>app shell</div> }));
mockModule<typeof Router>('@tanstack/react-router', (real) => ({
  ...real,
  Outlet: () => <div>page</div>,
  useRouterState: () => pathname,
}));

const { Route } = await import('@/routes/__root');
const RootLayout = Route.options.component!;

describe('root document head', () => {
  it('sets a same-origin referrer policy, so a proxy that sends no-referrer does not get every plain-HTTP read refused', async () => {
    const head = await Route.options.head?.({} as never);
    expect(head?.meta).toContainEqual({ name: 'referrer', content: 'same-origin' });
  });
});

describe('root layout', () => {
  it.each(['/login', '/denied', '/sign-in-window'])('renders %s without the app shell, so no live connection is opened or reported there', (path) => {
    pathname = path;
    render(<RootLayout />);
    expect(screen.getByText('page')).toBeDefined();
    expect(screen.queryByText('app shell')).toBeNull();
  });

  it('renders every other page inside the app shell', () => {
    pathname = '/docker';
    render(<RootLayout />);
    expect(screen.getByText('app shell')).toBeDefined();
  });
});
