import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type * as Router from '@tanstack/react-router';
import type * as AuthFunctions from '@/data/auth.functions';
import type * as Preload from '@/lib/constants/preload-queries';
import type * as Header from '@/components/header';
import type * as Mux from '@/lib/mux/mux-connection';
import { SESSION_QUERY_KEY } from '@/hooks/useAuth';
import { SYNTHETIC_ADMIN, type AuthUser } from '@/lib/auth/types';
import { queryClient } from '@/lib/query-client';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import { mockModule } from '@/lib/test/mock-module';

const admin: AuthUser = { id: 4, email: 'admin@example.com', name: 'Admin', role: 'admin' };

let sessionResult: () => Promise<AuthUser | null>;
const navigate = mock(() => Promise.resolve());
const preload = mock(() => Promise.resolve([]));

mockModule<typeof AuthFunctions>('@/data/auth.functions', (real) => ({ ...real, getSession: () => sessionResult() }));
mockModule<typeof Router>('@tanstack/react-router', (real) => ({
  ...real,
  useNavigate: () => navigate,
  useLocation: ({ select }: { select: (location: { pathname: string }) => string }) => select({ pathname: '/docker' }),
}));
mockModule<typeof Preload>('@/lib/constants/preload-queries', (real) => ({
  ...real,
  preloadDockerStats: preload,
  preloadZFSStats: preload,
  preloadProxmoxStats: preload,
}));
mockModule<typeof Header>('@/components/header', (real) => ({ ...real, default: () => <header>header</header> }));
mockModule<typeof Mux>('@/lib/mux/mux-connection', (real) => ({ ...real, muxConnection: new FakeMuxConnection() }));

const { default: AppShell } = await import('@/components/AppShell');

const pageRendered = mock();
function Page() {
  pageRendered();
  return <div>page</div>;
}

function renderShell() {
  render(
    <QueryClientProvider client={queryClient}>
      <AppShell><Page /></AppShell>
    </QueryClientProvider>,
  );
}

describe('AppShell', () => {
  beforeEach(() => {
    queryClient.clear();
    navigate.mockClear();
    preload.mockClear();
    pageRendered.mockClear();
  });

  it('never renders the page or loads its data for someone who is not signed in', async () => {
    sessionResult = () => Promise.resolve(null);
    renderShell();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/login' }));
    expect(pageRendered).not.toHaveBeenCalled();
    expect(preload).not.toHaveBeenCalled();
  });

  it('never renders the page when the first session check fails', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    sessionResult = () => Promise.reject(new Error('network down'));
    try {
      renderShell();
      await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/login' }));
      expect(pageRendered).not.toHaveBeenCalled();
      expect(preload).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([['signed in', admin], ['with sign-in off', SYNTHETIC_ADMIN]])('renders the page and preloads its data %s', async (_, user) => {
    sessionResult = () => Promise.resolve(user);
    renderShell();
    await screen.findByText('page');
    await waitFor(() => expect(preload).toHaveBeenCalledTimes(3));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps an open page when its session ends, so that unsaved changes survive', async () => {
    sessionResult = () => Promise.resolve(admin);
    renderShell();
    const page = await screen.findByText('page');
    act(() => { queryClient.setQueryData(SESSION_QUERY_KEY, null); });
    await waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/login' }));
    expect(screen.getByText('page')).toBe(page);
  });
});
