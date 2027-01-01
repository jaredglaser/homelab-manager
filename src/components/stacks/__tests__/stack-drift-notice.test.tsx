import { describe, expect, it, mock } from 'bun:test';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { STACKS_QUERY_KEY, STACK_DRIFT_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { mockModule } from '@/lib/test/mock-module';

const mockResolveDrift = mock(() => Promise.resolve({}));

mockModule<typeof import('@/data/stacks/functions')>('@/data/stacks/functions', (real) => ({ ...real, 
  resolveDrift: mockResolveDrift,
}));

const { MinimizableNotices, NoticePanel, NoticeToggle } = await import('@/components/ui/minimizable-notices');
const { stackDriftNotice } = await import('@/components/stacks/stack-drift-notice');

type Item = Parameters<typeof stackDriftNotice>[0];

const page = (item: Item) => (
  <MinimizableNotices place={item.host} notices={[stackDriftNotice(item)]}>
    <NoticeToggle />
    <NoticePanel />
  </MinimizableNotices>
);

const contentItem: Item = {
  kind: 'content',
  host: 'alpha',
  stack: 'plex',
  repoComposeHash: 'repo-hash',
  agentComposeHash: 'agent-hash',
  latestDeployStatus: 'succeeded',
};

const ghostItem: Item = {
  kind: 'ghost',
  host: 'alpha',
  stack: 'plex',
  repoComposeHash: 'repo-hash',
  latestDeployStatus: 'succeeded',
};

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const Wrapper = function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
  return { Wrapper, queryClient };
}

function renderWarning(item: Item = contentItem) {
  const { Wrapper, queryClient } = createWrapper();
  return { ...render(page(item), { wrapper: Wrapper }), queryClient };
}

describe('stackDriftNotice', () => {
  it.each([
    ['the compose files differ', contentItem, 'The compose file on alpha is different from the one in the repo.'],
    ['the host has no copy', ghostItem, 'This stack is in the repo but missing on alpha.'],
  ])('says what is wrong when %s', (_case, item, sentence) => {
    renderWarning(item);
    expect(screen.getByText(sentence)).toBeDefined();
  });

  it('renders the allowed resolutions for the drift kind', () => {
    renderWarning();
    expect(screen.getAllByRole('button').map((btn) => btn.textContent).filter(Boolean)).toEqual([
      'Redeploy repo version',
      'Adopt host version',
    ]);
  });

  it('opens a minimized warning when the file on the host changes again, not when the user saves', () => {
    const item = { ...contentItem, host: 'beta' };
    const { rerender } = renderWarning(item);
    const toggle = screen.getByRole('button', { name: /^Out of sync\. The compose file on beta/ });
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    rerender(page({ ...item, repoComposeHash: 'saved in the app' }));
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    rerender(page({ ...item, agentComposeHash: 'edited again' }));
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('requires confirmation naming the host, stack and what is overwritten', async () => {
    renderWarning();
    fireEvent.click(screen.getByRole('button', { name: 'Redeploy repo version' }));
    await screen.findByRole('dialog');
    expect(screen.getByText(/Redeploy repo version: alpha\/plex\?/i)).toBeDefined();
    expect(screen.getByText(/divergent compose file on alpha is overwritten/i)).toBeDefined();
    expect(screen.getByText(/\.drift-recovery/)).toBeDefined();
    expect(mockResolveDrift).not.toHaveBeenCalled();
  });

  it('resolves only after the confirmation is accepted', async () => {
    renderWarning();
    fireEvent.click(screen.getByRole('button', { name: 'Adopt host version' }));
    await screen.findByRole('dialog');
    expect(mockResolveDrift).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Adopt host version' }));
    await waitFor(() =>
      expect(mockResolveDrift).toHaveBeenCalledWith({
        data: { host: 'alpha', stack: 'plex', kind: 'content', resolution: 'trust_agent' },
      }),
    );
  });

  it('refreshes the drift report when a resolution fails, since the host may already have changed', async () => {
    mockResolveDrift.mockImplementationOnce(() => Promise.reject(new Error('teardown failed')));
    const { queryClient } = renderWarning();
    const invalidated: unknown[] = [];
    queryClient.invalidateQueries = ((filters: { queryKey: unknown }) => {
      invalidated.push(filters.queryKey);
      return Promise.resolve();
    }) as typeof queryClient.invalidateQueries;

    fireEvent.click(screen.getByRole('button', { name: 'Adopt host version' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Adopt host version' }));

    await waitFor(() => expect(invalidated).toEqual([STACK_DRIFT_QUERY_KEY, STACKS_QUERY_KEY]));
  });
});
