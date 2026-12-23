import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { useFormContext } from 'react-hook-form';
import type * as ComposeLoader from '@/components/stacks/ComposeEditorLoader';
import type * as StackFunctions from '@/data/stacks/functions';
import type * as ImageUpdateAlerts from '@/hooks/useImageUpdateAlerts';
import type * as StackStatus from '@/hooks/useStackStatus';
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { queryClient } from '@/lib/query-client';
import { mockModule } from '@/lib/test/mock-module';
import { seedSession } from '@/lib/test/session';
import { setupUser } from '@/lib/test/user-event';
import type { StackDetail, StackSummary } from '@/types/stacks';

const summary: StackSummary = {
  name: 'plex',
  host: 'alpha',
  syncStatus: 'in_sync',
  deployMode: 'manual',
  lastDeployAt: null,
  lastDeployStatus: null,
  containerCount: 0,
  icon: null,
};
const detail: StackDetail = {
  name: 'plex',
  host: 'alpha',
  syncStatus: 'in_sync',
  deployMode: 'manual',
  icon: null,
  composeContent: 'saved',
  lastDeployCommitSha: null,
  currentCommitSha: 'abc',
  variableNames: [],
};

const listStacks = mock((): Promise<StackSummary[]> => Promise.resolve([summary]));
const getStackDetail = mock((): Promise<StackDetail | null> => Promise.resolve(detail));

function ComposeInput() {
  return <input aria-label="compose" {...useFormContext().register('compose')} />;
}

mockModule<typeof StackFunctions>('@/data/stacks/functions', (real) => ({
  ...real,
  listStacks,
  getStackDetail,
  listManagedHostNames: () => Promise.resolve(['alpha']),
  getDeployHistory: () => Promise.resolve([]),
  scanDrift: () => Promise.resolve({
    items: [],
    summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
    scanErrors: [],
    hostAnomalies: [],
  }),
}));
mockModule<typeof StackStatus>('@/hooks/useStackStatus', (real) => ({
  ...real,
  useStackStatus: () => ({ statusMap: new Map(), deployVersion: 0 }),
}));
mockModule<typeof ImageUpdateAlerts>('@/hooks/useImageUpdateAlerts', (real) => ({ ...real, useImageUpdateAlerts: () => {} }));
mockModule<typeof ComposeLoader>('@/components/stacks/ComposeEditorLoader', (real) => ({
  ...real,
  default: ComposeInput,
}));

const { Route: StacksRoute } = await import('@/routes/stacks');
const { Route: ListRoute } = await import('@/routes/stacks/index');
const { Route: StackRoute } = await import('@/routes/stacks/$stackName');

// The generated tree would load every page of the app, so this wires only the stack routes the way it does.
interface Wireable { update: (options: object) => { addChildren: (children: unknown[]) => unknown } }
const root = createRootRoute();
const layout = (StacksRoute as unknown as Wireable).update({ id: '/stacks', path: '/stacks', getParentRoute: () => root as unknown });
const list = (ListRoute as unknown as Wireable).update({ id: '/', path: '/', getParentRoute: () => StacksRoute });
const stack = (StackRoute as unknown as Wireable).update({ id: '/$stackName', path: '/$stackName', getParentRoute: () => StacksRoute });
const routeTree = root.addChildren([layout.addChildren([list, stack])] as never) as unknown as typeof root;

// Otherwise a failed refetch renders in a later timer, and "the page is still there" would hold before it did.
notifyManager.setScheduler((notify) => { notify(); });

const missing = new TaggedServerError('stacks_repository_missing', STACKS_ACTION_REFUSED_MESSAGE);
const checkAgain = () => screen.queryAllByRole('button', { name: 'Check again' });

function open(path: string) {
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [path] }) });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

async function refetchAll() {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: STACKS_QUERY_KEY });
    await queryClient.refetchQueries({ queryKey: ['stack-detail'] });
  });
}

function failBoth(failure: Error) {
  listStacks.mockImplementation(() => Promise.reject(failure));
  getStackDetail.mockImplementation(() => Promise.reject(failure));
}

function succeedBoth() {
  listStacks.mockImplementation(() => Promise.resolve([summary]));
  getStackDetail.mockImplementation(() => Promise.resolve(detail));
}

describe('stack pages when a load fails', () => {
  beforeEach(() => {
    queryClient.clear();
    seedSession('admin');
    succeedBoth();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  test('an open stack page keeps unsaved text, shows the message once and recovers with Check again', async () => {
    const user = setupUser();
    open('/stacks/plex');
    await user.type(await screen.findByLabelText('compose'), ' and edited');

    failBoth(missing);
    await refetchAll();
    expect(checkAgain()).toHaveLength(1);
    expect(screen.getByLabelText<HTMLInputElement>('compose').value).toBe('saved and edited');

    succeedBoth();
    await user.click(checkAgain()[0]);
    await waitFor(() => { expect(checkAgain()).toHaveLength(0); });
    expect(screen.getByLabelText<HTMLInputElement>('compose').value).toBe('saved and edited');
  });

  test('a failed list load leaves an open stack page alone', async () => {
    const user = setupUser();
    failBoth(missing);
    getStackDetail.mockImplementation(() => Promise.resolve(detail));
    open('/stacks/plex');
    await user.type(await screen.findByLabelText('compose'), ' and edited');

    await act(() => queryClient.query({ queryKey: STACKS_QUERY_KEY, queryFn: listStacks, retry: false }).catch(() => {}));
    expect(checkAgain()).toHaveLength(0);
    expect(screen.getByLabelText<HTMLInputElement>('compose').value).toBe('saved and edited');
  });

  test('a stack page opened during the outage shows only the message, once', async () => {
    failBoth(missing);
    open('/stacks/plex');
    await waitFor(() => { expect(checkAgain()).toHaveLength(1); });
    expect(screen.queryByLabelText('compose')).toBeNull();
  });

  test('the message replaces the list, also a cached one, until Check again finds the repository', async () => {
    const user = setupUser();
    open('/stacks');
    await screen.findByText('Stacks Overview');

    failBoth(missing);
    await refetchAll();
    expect(checkAgain()).toHaveLength(1);
    expect(screen.queryByText('Stacks Overview')).toBeNull();

    succeedBoth();
    await user.click(checkAgain()[0]);
    await screen.findByText('Stacks Overview');
    expect(checkAgain()).toHaveLength(0);
  });

  describe('for another reason', () => {
    const outage = new TaggedServerError('invalid_input', 'database is down');

    test.each([
      ['/stacks', () => screen.queryByText('Stacks Overview')],
      ['/stacks/plex', () => screen.queryByLabelText('compose')],
    ])('%s keeps the page it already loaded', async (path, page) => {
      open(path);
      await waitFor(() => { expect(page()).not.toBeNull(); });
      failBoth(outage);
      await refetchAll();
      expect(page()).not.toBeNull();
    });

    test.each([
      ['/stacks', 'Failed to load stacks: database is down'],
      ['/stacks/plex', 'Failed to load: database is down'],
    ])('%s says so when nothing is loaded', async (path, message) => {
      failBoth(outage);
      open(path);
      await screen.findByText(message);
    });
  });
});
