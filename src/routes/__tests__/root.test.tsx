import { describe, expect, it, mock } from 'bun:test';
import { act, render, screen } from '@testing-library/react';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router';

await mock.module('@/components/AppShell', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="shell">{children}</div>,
}));

const { Route } = await import('@/routes/__root');

/** The app's root layout with the sign-in pages and one other page. `loginLoads` holds /login back, as its code download does in the app. */
async function renderAt(path: string, loginLoads?: Promise<undefined>) {
  const layout = Route.options.component!;
  const root = createRootRoute({ component: layout });
  const routes = ['/docker', '/login', '/denied', '/sign-in-window'].map((to) => createRoute({
    getParentRoute: () => root,
    path: to,
    loader: () => (to === '/login' ? loginLoads : undefined),
    component: () => <div>page {to}</div>,
  }));
  const router = createRouter({
    routeTree: root.addChildren(routes),
    history: createMemoryHistory({ initialEntries: [path] }),
    defaultPendingMs: 0,
  });
  await act(async () => { render(<RouterProvider router={router as never} />); });
  return router;
}

describe('root document head', () => {
  it('sets a same-origin referrer policy, so a proxy that sends no-referrer does not get every plain-HTTP read refused', async () => {
    const head = await Route.options.head?.({} as never);
    expect(head?.meta).toContainEqual({ name: 'referrer', content: 'same-origin' });
  });
});

describe('root layout', () => {
  it.each(['/login', '/denied', '/sign-in-window'])('renders %s without the app shell, so no live connection is opened or reported there', async (path) => {
    await renderAt(path);
    expect(screen.getByText(`page ${path}`)).toBeDefined();
    expect(screen.queryByTestId('shell')).toBeNull();
  });

  it('renders every other page inside the app shell', async () => {
    await renderAt('/docker');
    expect(screen.getByTestId('shell').contains(screen.getByText('page /docker'))).toBe(true);
  });

  it('keeps the shell around the old page until the sign-in page replaces it', async () => {
    const loginLoads = Promise.withResolvers<undefined>();
    const router = await renderAt('/docker', loginLoads.promise);

    let navigation!: Promise<void>;
    act(() => { navigation = router.navigate({ to: '/login' } as never); });
    expect(router.state.location.pathname).toBe('/login');
    expect(screen.getByTestId('shell').contains(screen.getByText('page /docker'))).toBe(true);

    await act(async () => {
      loginLoads.resolve(undefined);
      await navigation;
    });
    expect(screen.getByText('page /login')).toBeDefined();
    expect(screen.queryByTestId('shell')).toBeNull();
  });
});
