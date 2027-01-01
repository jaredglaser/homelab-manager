import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { useFormContext } from 'react-hook-form';
import type * as ComposeLoader from '@/components/stacks/ComposeEditorLoader';
import type * as StackFunctions from '@/data/stacks/functions';
import type * as ImageUpdateRefetch from '@/hooks/useImageUpdateRefetch';
import type * as Mux from '@/lib/mux/mux-connection';
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { STACKS_ACTION_REFUSED_MESSAGE, STACKS_DATABASE_AWAY_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { queryClient } from '@/lib/query-client';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import { mockModule } from '@/lib/test/mock-module';
import { seedSession } from '@/lib/test/session';
import { setupUser } from '@/lib/test/user-event';
import type { StackDeployRecord, StackDetail, StackDriftReport, StackSummary } from '@/types/stacks';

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
  envNames: [],
};

const listManagedHostNames = mock((): Promise<string[]> => Promise.resolve(['alpha']));
const listStacks = mock((): Promise<StackSummary[]> => Promise.resolve([summary]));
const untracked: StackDriftReport = {
  items: [{ kind: 'untracked', host: 'alpha', stack: 'grafana', agentComposeHash: 'hash' }],
  summary: { total: 1, ghost: 0, untracked: 1, content: 0 },
  scanErrors: [],
  hostAnomalies: [],
};
const noDrift: StackDriftReport = { ...untracked, items: [], summary: { total: 0, ghost: 0, untracked: 0, content: 0 } };
const scanDrift = mock((): Promise<StackDriftReport> => Promise.resolve(noDrift));
const getDeployHistory = mock((): Promise<StackDeployRecord[]> => Promise.resolve([]));
const getStackDetail = mock((): Promise<StackDetail | null> => Promise.resolve(detail));

function ComposeInput() {
  return <input aria-label="compose" {...useFormContext().register('compose')} />;
}

mockModule<typeof StackFunctions>('@/data/stacks/functions', (real) => ({
  ...real,
  listStacks,
  getStackDetail,
  listManagedHostNames,
  getDeployHistory,
  scanDrift,
}));
const fakeMux = new FakeMuxConnection();
mockModule<typeof Mux>('@/lib/mux/mux-connection', (real) => ({ ...real, muxConnection: fakeMux }));
mockModule<typeof ImageUpdateRefetch>('@/hooks/useImageUpdateRefetch', (real) => ({ ...real, useImageUpdateRefetch: () => {} }));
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
    await queryClient.refetchQueries({ queryKey: ['managed-host-names'] });
    await queryClient.refetchQueries({ queryKey: ['stack-detail'] });
  });
}

function failBoth(failure: Error) {
  listStacks.mockImplementation(() => Promise.reject(failure));
  getStackDetail.mockImplementation(() => Promise.reject(failure));
}

function succeedBoth() {
  listManagedHostNames.mockImplementation(() => Promise.resolve(['alpha']));
  listStacks.mockImplementation(() => Promise.resolve([summary]));
  getStackDetail.mockImplementation(() => Promise.resolve(detail));
  scanDrift.mockImplementation(() => Promise.resolve(noDrift));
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

  test('a cached list stays away when a later load fails another way, until the server sends one', async () => {
    const user = setupUser();
    open('/stacks');
    await screen.findByText('Stacks Overview');
    failBoth(missing);
    await refetchAll();

    failBoth(new TaggedServerError('invalid_input', 'still starting'));
    await refetchAll();
    expect(queryClient.getQueryState(STACKS_QUERY_KEY)?.status).toBe('error');
    expect(screen.queryByText('Stacks Overview')).toBeNull();
    expect(screen.getByRole('link', { name: 'Start over' })).toBeDefined();

    succeedBoth();
    await user.click(checkAgain()[0]);
    await screen.findByText('Stacks Overview');
    expect(checkAgain()).toHaveLength(0);
  });

  test('an open stack page keeps a message and Check again when the web container is still starting', async () => {
    const user = setupUser();
    open('/stacks/plex');
    await screen.findByLabelText('compose');
    failBoth(missing);
    await refetchAll();

    // A refusal is the only way to fail without retries, which would outlast the test.
    failBoth(new TaggedServerError('invalid_input', 'still starting'));
    await user.click(checkAgain()[0]);
    await screen.findByText('Failed to load stacks: still starting');

    expect(checkAgain()).toHaveLength(1);
  });

  test.each(['/stacks', '/stacks/plex'])('%s says that the database is away from the first failed load on, and loads by itself once it is back', async (path) => {
    for (const queryKey of [STACKS_QUERY_KEY, ['managed-host-names'], ['stack-detail']]) queryClient.setQueryDefaults(queryKey, { retryDelay: 20 });
    const away = new TaggedServerError('database_away', 'away');
    failBoth(away);
    listManagedHostNames.mockImplementation(() => Promise.reject(away));
    open(path);
    await screen.findByText(STACKS_DATABASE_AWAY_MESSAGE);
    expect(checkAgain()).toHaveLength(0);

    succeedBoth();
    await waitFor(() => { expect(screen.queryByText('Stacks Overview') ?? screen.queryByLabelText('compose')).not.toBeNull(); });
    expect(screen.queryByText(STACKS_DATABASE_AWAY_MESSAGE)).toBeNull();
  });

  test('/stacks goes on trying to load the host names for as long as the database is away', async () => {
    queryClient.setQueryDefaults(['managed-host-names'], { retryDelay: 1 });
    listManagedHostNames.mockClear();
    listManagedHostNames.mockImplementation(() => Promise.reject(new TaggedServerError('database_away', 'away')));
    open('/stacks');
    await waitFor(() => { expect(listManagedHostNames.mock.calls.length).toBeGreaterThan(6); });

    listManagedHostNames.mockImplementation(() => Promise.resolve(['alpha']));
    await screen.findByText('Stacks Overview');
  });

  test.each(['/stacks', '/stacks/plex'])('%s offers Check again when the first load fails', async (path) => {
    const user = setupUser();
    failBoth(new TaggedServerError('invalid_input', 'database is down'));
    open(path);
    await screen.findByText('Failed to load stacks: database is down');

    succeedBoth();
    await user.click(checkAgain()[0]);
    await waitFor(() => { expect(screen.queryByText('Stacks Overview') ?? screen.queryByLabelText('compose')).not.toBeNull(); });
    expect(checkAgain()).toHaveLength(0);
  });

  test.each<[string, (failure: Error) => void]>([
    ['stack list', (failure) => { listStacks.mockImplementation(() => Promise.reject(failure)); }],
    ['host names', (failure) => { listManagedHostNames.mockImplementation(() => Promise.reject(failure)); }],
  ])('a loaded list and a typed stack name stay when loading the %s again fails', async (_label, failLoad) => {
    const user = setupUser();
    open('/stacks');
    await user.click(await screen.findByRole('button', { name: 'New stack' }));
    await user.type(await screen.findByLabelText('Stack Name'), 'grafana');

    queryClient.setQueryDefaults(['managed-host-names'], { retry: false });
    failLoad(new TaggedServerError('invalid_input', 'timeout'));
    await refetchAll();
    await screen.findByText('Failed to load stacks: timeout');
    expect(screen.getByText('Stacks Overview')).toBeDefined();
    expect(screen.getByLabelText<HTMLInputElement>('Stack Name').value).toBe('grafana');
  });

  test('Refresh in Stack Drift during an outage brings the list page to the message', async () => {
    const user = setupUser();
    scanDrift.mockImplementation(() => Promise.resolve(untracked));
    open('/stacks');
    const refresh = await screen.findByRole('button', { name: 'Refresh' });

    failBoth(missing);
    scanDrift.mockImplementation(() => Promise.reject(missing));
    await user.click(refresh);
    await waitFor(() => { expect(checkAgain()).toHaveLength(1); });
    expect(screen.queryByText('alpha/grafana')).toBeNull();
  });

  test.each(['/stacks', '/stacks/plex'])('%s scans for drift again on Check again, also when the last scan is recent', async (path) => {
    const user = setupUser();
    open(path);
    await waitFor(() => { expect(scanDrift).toHaveBeenCalled(); });
    failBoth(missing);
    await refetchAll();

    succeedBoth();
    scanDrift.mockClear();
    await user.click(checkAgain()[0]);
    await waitFor(() => { expect(scanDrift).toHaveBeenCalledTimes(1); });
  });

  test('Start over shows the untracked stacks after Check again', async () => {
    const user = setupUser();
    open('/stacks');
    await screen.findByText('Stacks Overview');
    failBoth(missing);
    await refetchAll();

    listStacks.mockImplementation(() => Promise.resolve([]));
    scanDrift.mockImplementation(() => Promise.resolve(untracked));
    await user.click(checkAgain()[0]);
    await screen.findByText('No stacks yet.');
    await screen.findByText('alpha/grafana');
  });
});

describe('an open stack page that was disconnected while its deploy ended', () => {
  const deploy = (status: 'in_progress' | 'failed'): StackDeployRecord => ({
    id: 1, stack: 'plex', host: 'alpha', commitSha: 'abc', envHash: 'env', status, trigger: 'ui', action: 'deploy', forceRecreate: false, logs: null, createdAt: '2026-03-21T00:00:00Z',
  });

  beforeEach(() => {
    queryClient.clear();
    seedSession('admin');
    succeedBoth();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    getDeployHistory.mockImplementation(() => Promise.resolve([]));
  });

  test('reads the deploys and the stack list again and frees the buttons', async () => {
    getDeployHistory.mockImplementation(() => Promise.resolve([deploy('in_progress')]));
    open('/stacks/plex');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(true));
    queryClient.setQueryData(STACKS_QUERY_KEY, [summary]);

    getDeployHistory.mockImplementation(() => Promise.resolve([deploy('failed')]));
    act(() => { fakeMux.emitWire('stack-status', 'data', { type: 'deploys_missed' }); });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).hasAttribute('disabled')).toBe(false));
    expect(queryClient.getQueryState(STACKS_QUERY_KEY)?.isInvalidated).toBe(true);
  });
});
