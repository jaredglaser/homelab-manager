import { describe, it, expect, mock, spyOn, beforeEach } from 'bun:test';
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session';
import { setupUser } from '@/lib/test/user-event';
import { SESSION_QUERY_KEY, VIEWER_DENIED_COPY } from '@/hooks/useAuth';
import { SECRETS_DENIED_COPY } from '@/components/stacks/StackEditorForm';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useFormContext } from 'react-hook-form';
import { DASHBOARD_UNREACHABLE_MESSAGE, STACK_DELETE_FAILED_MESSAGE, STACKS_ACTION_REFUSED_MESSAGE } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { muxConnection } from '@/lib/mux/mux-connection';
import type { AuthUser } from '@/lib/auth/types';
import type { StackDetail, StackDeployRecord, DeployStatus, StackDriftItem, StackDriftReport } from '@/types/stacks';
import type { ImageUpdateSummary } from '@/types/image-updates';
import { DEPLOY_HISTORY_QUERY_KEY, IMAGE_UPDATE_INFO_QUERY_KEY, STACK_DRIFT_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { mockModule } from '@/lib/test/mock-module';
import { queryClient } from '@/lib/query-client';

// Router hooks are the only things StackEditorForm needs from the router; stub
// them so we can drive the blocker state and observe navigation.
const realRouter = await import('@tanstack/react-router');
const navigateSpy = mock((_opts: unknown) => {});
let capturedBlockerOpts: { shouldBlockFn: () => boolean; enableBeforeUnload?: () => boolean } | undefined;
const proceedSpy = mock(() => {});
const resetSpy = mock(() => {});
let blockerReturn: { status: 'idle' | 'blocked'; next?: { pathname: string }; proceed: () => void; reset: () => void } = {
  status: 'idle', proceed: proceedSpy, reset: resetSpy,
};
mockModule<typeof import('@tanstack/react-router')>('@tanstack/react-router', (real) => ({ ...real, 
  ...realRouter,
  useNavigate: () => navigateSpy,
  useBlocker: (opts: typeof capturedBlockerOpts) => { capturedBlockerOpts = opts; return blockerReturn; },
}));

let mockCanWrite = true;
mockModule<typeof import('@/hooks/useAuth')>('@/hooks/useAuth', (real) => ({ ...real, 
  useCanWrite: () => mockCanWrite,
}));

// Compose/secrets panels are stubbed with inputs bound to the shared form so
// tests can dirty the fields; the rest are inert stand-ins.
let editorLoaded = true;
mock.module('@/components/stacks/ComposeEditorLoader', () => ({
  default: () => {
    const { register } = useFormContext();
    if (!editorLoaded) return null;
    return <input aria-label="compose-input" {...register('compose')} />;
  },
}));
mock.module('@/components/stacks/VariablesPanel', () => ({
  default: () => {
    const { register } = useFormContext();
    return <input aria-label="secret-input" {...register('secrets.FOO')} />;
  },
}));
mock.module('@/components/stacks/DeployHistoryList', () => ({
  default: ({ onApprove, onReject, onRollbackComplete, onRollbackError }: {
    onApprove: (id: number) => void;
    onReject: (id: number) => void;
    onRollbackComplete: (result: { deployId: number; status: string; logs: string }) => void;
    onRollbackError: (err: Error) => void;
  }) => (
    <div>
      deploy-history
      <button onClick={() => onApprove(7)}>approve</button>
      <button onClick={() => onReject(7)}>reject</button>
      <button onClick={() => onRollbackComplete({ deployId: 99, status: 'succeeded', logs: '' })}>rollback-ok</button>
      <button onClick={() => onRollbackError(new Error('rollback boom'))}>rollback-err</button>
    </div>
  ),
}));
mock.module('@/components/stacks/StackContainersPanel', () => ({
  default: ({ onRecreate, isDeploying }: { onRecreate: () => void; isDeploying: boolean }) => (
    <div>
      containers-panel
      <button onClick={onRecreate}>containers-recreate</button>
      <span data-testid="containers-is-deploying">{String(isDeploying)}</span>
    </div>
  ),
}));
mock.module('@/components/stacks/StackActionBar', () => ({
  default: ({ onDeploy, onUpdate, onTeardown, onDelete, isDeploying, activeDeploy }: { onDeploy: () => void; onUpdate: () => void; onTeardown: () => void; onDelete: () => void; isDeploying: boolean; activeDeploy: { status: string; action: string } | null }) => (
    <div>
      <button onClick={onDeploy}>action-deploy</button>
      <button onClick={onUpdate}>action-update</button>
      <button onClick={onTeardown}>action-teardown</button>
      <button onClick={onDelete}>action-delete</button>
      <span data-testid="is-deploying">{String(isDeploying)}</span>
      <span data-testid="active-deploy">{activeDeploy ? `${activeDeploy.status}:${activeDeploy.action}` : 'none'}</span>
    </div>
  ),
}));
mock.module('@/components/stacks/StackSettingsDialog', () => ({
  default: ({ open, hidden, onSave }: { open: boolean; hidden: boolean; onSave: (host: string, autoDeploy: boolean) => void }) =>
    open && !hidden ? <button onClick={() => onSave('host2', true)}>settings-save</button> : null,
}));
mock.module('@/components/stacks/DeleteStackDialog', () => ({
  default: ({ open, isLoading, onConfirm }: { open: boolean; isLoading: boolean; onConfirm: (teardown: boolean) => void }) =>
    open ? <button disabled={isLoading} onClick={() => onConfirm(false)}>confirm-delete</button> : null,
}));

const mockShowToast = mock((_message: string, _severity: string) => {});
mockModule<typeof import('@/hooks/toastAtom')>('@/hooks/toastAtom', (real) => ({ ...real,  useToast: () => ({ showToast: mockShowToast }) }));

type DeleteResult = { status: 'removed'; commitSha: string } | { status: 'teardown-pending'; deployId: number };
// Fresh id per call: the deployToastGate singleton dedupes by id across this whole file.
let nextDeployId = 1;
let nextResumeDeployId = 5000;
const mockTriggerDeploy = mock((_args: unknown): Promise<{ deployId: number; status: DeployStatus; logs: string }> => Promise.resolve({ deployId: nextDeployId++, status: 'succeeded', logs: '' }));
const mockDeleteStack = mock((_args: unknown): Promise<DeleteResult> => Promise.resolve({ status: 'removed', commitSha: 'x' }));
const mockUpdateSettings = mock((_args: unknown) => Promise.resolve({ commitSha: 'x' }));
const mockResumeDeploy = mock((_args: unknown): Promise<{ deployId: number; status: DeployStatus; logs: string }> => Promise.resolve({ deployId: nextResumeDeployId++, status: 'succeeded', logs: '' }));
const mockRejectDeploy = mock((_args: unknown) => Promise.resolve({ deployId: 1 }));
const mockScanDrift = mock((): Promise<StackDriftReport> => Promise.resolve({
  items: [],
  summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
  scanErrors: [],
  hostAnomalies: [],
}));
const mockGetDeployHistory = mock((_args: unknown): Promise<StackDeployRecord[]> => Promise.resolve([]));
const mockCheckImageUpdates = mock(
  (_args: unknown): Promise<{ summaries: ImageUpdateSummary[]; checked: number; failed: number }> =>
    Promise.resolve({ summaries: [], checked: 0, failed: 0 }),
);
const mockGetStackDetail = mock((): Promise<StackDetail | null> => Promise.resolve(null));
const realFns = await import('@/data/stacks/functions');
mockModule<typeof import('@/data/stacks/functions')>('@/data/stacks/functions', (real) => ({ ...real, 
  ...realFns,
  getDeployHistory: mockGetDeployHistory,
  listManagedHostNames: mock(() => Promise.resolve([])),
  triggerDeploy: mockTriggerDeploy,
  deleteStack: mockDeleteStack,
  updateStackSettings: mockUpdateSettings,
  resumeDeploy: mockResumeDeploy,
  rejectDeploy: mockRejectDeploy,
  scanDrift: mockScanDrift,
  checkImageUpdates: mockCheckImageUpdates,
  getStackDetail: mockGetStackDetail,
}));

const detail: StackDetail = {
  name: 'web',
  host: 'host1',
  syncStatus: 'in_sync',
  deployMode: 'manual',
  icon: null,
  composeContent: 'image: nginx',
  lastDeployCommitSha: null,
  currentCommitSha: 'abc',
  variableNames: [],
  envNames: [],
};

async function renderForm() {
  const { default: StackEditorForm } = await import('@/components/stacks/StackEditorForm');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ui = (d: StackDetail) => (
    <QueryClientProvider client={queryClient}>
      <StackEditorForm stackName="web" detail={d} />
    </QueryClientProvider>
  );
  const result = render(ui(detail));
  return { ...result, queryClient, rerenderWith: (d: StackDetail) => result.rerender(ui(d)) };
}

beforeEach(() => {
  seedSession('admin');
});

describe('StackEditorForm', () => {
  beforeEach(() => {
    navigateSpy.mockClear();
    proceedSpy.mockClear();
    resetSpy.mockClear();
    mockShowToast.mockClear();
    mockTriggerDeploy.mockClear();
    mockDeleteStack.mockClear();
    mockUpdateSettings.mockClear();
    mockResumeDeploy.mockClear();
    mockRejectDeploy.mockClear();
    mockTriggerDeploy.mockImplementation(() => Promise.resolve({ deployId: nextDeployId++, status: 'succeeded' as const, logs: '' }));
    mockDeleteStack.mockImplementation(() => Promise.resolve({ status: 'removed', commitSha: 'x' }));
    mockUpdateSettings.mockImplementation(() => Promise.resolve({ commitSha: 'x' }));
    mockResumeDeploy.mockImplementation(() => Promise.resolve({ deployId: nextResumeDeployId++, status: 'succeeded' as const, logs: '' }));
    mockRejectDeploy.mockImplementation(() => Promise.resolve({ deployId: 1 }));
    editorLoaded = true;
    capturedBlockerOpts = undefined;
    blockerReturn = { status: 'idle', proceed: proceedSpy, reset: resetSpy };
    mockCanWrite = true;
    mockScanDrift.mockClear();
    mockGetDeployHistory.mockClear();
    mockCheckImageUpdates.mockClear();
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({ summaries: [], checked: 0, failed: 0 }));
    mockGetDeployHistory.mockImplementation(() => Promise.resolve([]));
  });

  function deployRecord(overrides: Partial<StackDeployRecord>): StackDeployRecord {
    return {
      id: 7,
      stack: 'web',
      host: 'host1',
      commitSha: 'abc',
      envHash: '',
      status: 'succeeded',
      trigger: 'ui',
      action: 'deploy',
      forceRecreate: false,
      logs: null,
      createdAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it('blocks the actions while the history holds an active row for this host', async () => {
    mockGetDeployHistory.mockImplementation(() => Promise.resolve([
      deployRecord({ id: 9, status: 'in_progress', action: 'update' }),
      deployRecord({ id: 8, status: 'succeeded' }),
    ]));
    await renderForm();
    await waitFor(() => expect(screen.getByTestId('active-deploy').textContent).toBe('in_progress:update'));
    expect(screen.getByTestId('is-deploying').textContent).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'action-update' }));
    expect(mockTriggerDeploy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('tab', { name: 'Containers' }));
    await waitFor(() => expect(screen.getByTestId('containers-is-deploying').textContent).toBe('true'));
  });

  it('ignores active rows that belong to another host', async () => {
    mockGetDeployHistory.mockImplementation(() => Promise.resolve([
      deployRecord({ id: 9, status: 'in_progress', host: 'host2' }),
    ]));
    await renderForm();
    await waitFor(() => expect(mockGetDeployHistory).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('active-deploy').textContent).toBe('none'));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    expect(mockTriggerDeploy).toHaveBeenCalledTimes(1);
  });

  it('does not scan for drift without deploy permission', async () => {
    mockCanWrite = false;
    await renderForm();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'web' })).toBeDefined());
    expect(mockScanDrift).not.toHaveBeenCalled();
  });

  it('rescans for drift after a successful deploy', async () => {
    await renderForm();
    await waitFor(() => expect(mockScanDrift).toHaveBeenCalledTimes(1));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });

    await waitFor(() => expect(mockScanDrift).toHaveBeenCalledTimes(2));
  });

  describe('drift warning', () => {
    const target = { host: 'host1', stack: 'web' };
    const hashes = { repoComposeHash: 'repo-hash', agentComposeHash: 'agent-hash' };

    async function renderWithDrift(item: StackDriftItem) {
      mockScanDrift.mockImplementationOnce(() => Promise.resolve({
        items: [item],
        summary: { total: 1, ghost: 0, untracked: 0, content: 0, [item.kind]: 1 },
        scanErrors: [],
        hostAnomalies: [],
      }));
      const { queryClient } = await renderForm();
      await waitFor(() => expect(queryClient.getQueryData<StackDriftReport>(STACK_DRIFT_QUERY_KEY)?.items).toEqual([item]));
      return queryClient;
    }

    it('stays minimized while the host cannot be read or the user may not see it, and opens when the drift was solved and comes back', async () => {
      const queryClient = await renderWithDrift({ kind: 'content', ...target, ...hashes, latestDeployStatus: 'succeeded' });
      const drifted = queryClient.getQueryData<StackDriftReport>(STACK_DRIFT_QUERY_KEY)!;
      const scan = (report: Partial<StackDriftReport>) => act(() => { queryClient.setQueryData(STACK_DRIFT_QUERY_KEY, { ...drifted, ...report }); });
      const isShown = () => screen.queryByRole('button', { name: /^Out of sync/ }) !== null;
      const isOpen = () => screen.queryByRole('button', { name: 'Minimize' }) !== null;

      fireEvent.click(await screen.findByRole('button', { name: 'Minimize' }));
      scan({ items: [], scanErrors: [{ host: target.host, message: 'no answer' }] });
      await waitFor(() => expect(isShown()).toBe(false));
      scan({});
      await waitFor(() => expect(isShown()).toBe(true));
      mockCanWrite = false;
      scan({ summary: { ...drifted.summary, total: 2 } });
      await waitFor(() => expect(isShown()).toBe(false));
      mockCanWrite = true;
      scan({});
      await waitFor(() => expect(isShown()).toBe(true));
      expect(isOpen()).toBe(false);
      scan({ items: [] });
      await waitFor(() => expect(isShown()).toBe(false));
      scan({});
      await waitFor(() => expect(isOpen()).toBe(true));
    });

    it.each<[StackDriftItem, string]>([
      [{ kind: 'content', ...target, ...hashes, latestDeployStatus: 'succeeded' }, 'Redeploy repo version'],
      [{ kind: 'ghost', ...target, repoComposeHash: 'repo-hash', latestDeployStatus: 'succeeded' }, 'Redeploy from repo'],
    ])('shows drift of a stack the repo holds: %j', async (item, resolution) => {
      await renderWithDrift(item);
      expect(await screen.findByRole('button', { name: resolution })).toBeDefined();
    });

    it('leaves out untracked, which a scan from before the stack was added still reports', async () => {
      await renderWithDrift({ kind: 'untracked', ...target, agentComposeHash: 'agent-hash' });
      expect(screen.queryByRole('button', { name: 'Adopt into repo' })).toBeNull();
    });
  });

  it('renders the header and all four tabs', async () => {
    await renderForm();
    expect(screen.getByRole('heading', { name: 'web' })).toBeDefined();
    for (const name of ['Compose', 'Secrets', 'Containers', 'Deploys']) {
      expect(screen.getByRole('tab', { name: new RegExp(name) })).toBeDefined();
    }
  });

  it('is not dirty initially: no tab dot and blocker allows navigation', async () => {
    await renderForm();
    expect(screen.queryByLabelText('unsaved changes')).toBeNull();
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(false);
  });

  it('marks the Compose tab dirty and blocks navigation once the draft changes', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });

    await waitFor(() => expect(screen.getAllByLabelText('unsaved changes')).toHaveLength(1));
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true);
    expect(capturedBlockerOpts?.enableBeforeUnload?.()).toBe(true);
  });

  it('adopts newly saved compose content when the field is clean', async () => {
    const { rerenderWith } = await renderForm();
    const input = screen.getByLabelText('compose-input') as HTMLInputElement;
    expect(input.value).toBe('image: nginx');

    rerenderWith({ ...detail, composeContent: 'image: redis' });
    await waitFor(() => expect(input.value).toBe('image: redis'));
  });

  it('shows the newly saved compose content in an editor that had not loaded before', async () => {
    editorLoaded = false;
    const { rerenderWith } = await renderForm();
    rerenderWith({ ...detail, composeContent: 'image: redis' });
    editorLoaded = true;
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));
    fireEvent.click(screen.getByRole('tab', { name: /Compose/ }));
    expect(screen.getByLabelText<HTMLInputElement>('compose-input').value).toBe('image: redis');
  });

  it('preserves an in-progress compose draft when saved content changes underneath', async () => {
    const { rerenderWith } = await renderForm();
    const input = screen.getByLabelText('compose-input') as HTMLInputElement;
    act(() => { fireEvent.change(input, { target: { value: 'image: mine' } }); });

    rerenderWith({ ...detail, composeContent: 'image: redis' });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));
    expect(input.value).toBe('image: mine');

    act(() => { fireEvent.change(input, { target: { value: 'image: nginx' } }); });
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true);
    act(() => { fireEvent.change(input, { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(false));
  });

  it('tracks dirty state for edited secret values', async () => {
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Secrets/ }));
    act(() => { fireEvent.change(screen.getByLabelText('secret-input'), { target: { value: 'sekret' } }); });

    await waitFor(() => expect(screen.getAllByLabelText('unsaved changes')).toHaveLength(1));
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true);
  });

  it('switches to the containers and deploys panels', async () => {
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Containers/ }));
    expect(screen.getByText('containers-panel')).toBeDefined();
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));
    expect(screen.getByText('deploy-history')).toBeDefined();
  });

  it('shows the unsaved-changes dialog while blocked and wires the actions', async () => {
    blockerReturn = { status: 'blocked', next: { pathname: '/docker' }, proceed: proceedSpy, reset: resetSpy };
    await renderForm();

    const dialog = screen.getByRole('alertdialog', { name: 'Unsaved changes' });
    expect(within(dialog).getByText('You have unsaved changes that will be lost if you leave. Save them first, or discard to continue.')).toBeDefined();
    expect(within(dialog).getAllByRole('button').map((button) => button.textContent)).toEqual(['Keep editing', 'Discard changes']);
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(proceedSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(resetSpy).toHaveBeenCalledTimes(1);
  });

  function endSession() {
    queryClient.setQueryData(SESSION_QUERY_KEY, null);
    blockerReturn = { status: 'blocked', next: { pathname: '/login' }, proceed: proceedSpy, reset: resetSpy };
  }

  it('offers to sign in again when the page would go to sign-in, and stays once the user is signed in again', async () => {
    const { rerenderWith } = await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: mine' } }); });
    const reconnect = spyOn(muxConnection, 'reconnectNow').mockImplementation(() => {});
    act(endSession);
    rerenderWith(detail);

    const dialog = screen.getByRole('alertdialog', { name: 'Your sign-in has ended' });
    expect(within(dialog).getByText('Sign in again with the same account to keep your changes.')).toBeDefined();
    expect(resetSpy).not.toHaveBeenCalled();

    act(() => { seedSession('admin'); });
    await waitFor(() => expect(resetSpy).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(proceedSpy).not.toHaveBeenCalled();
    expect(reconnect).toHaveBeenCalled();
    reconnect.mockRestore();
    expect(screen.getByLabelText<HTMLInputElement>('compose-input').value).toBe('image: mine');
  });

  it('puts the sign-in question before an open Stack Settings dialog, which comes back afterwards', async () => {
    const { rerenderWith } = await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'stack settings' }));
    act(endSession);
    rerenderWith(detail);
    expect(screen.getByRole('alertdialog', { name: 'Your sign-in has ended' })).toBeDefined();
    expect(screen.queryAllByText('settings-save')).toHaveLength(0);

    act(() => { seedSession('admin'); });
    blockerReturn = { status: 'idle', proceed: proceedSpy, reset: resetSpy };
    rerenderWith({ ...detail });
    expect(await screen.findByText('settings-save')).toBeDefined();
  });

  it('discards the changes and goes to sign-in when the user chooses that', async () => {
    endSession();
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(proceedSpy).toHaveBeenCalledTimes(1);
  });

  function signIn(user: AuthUser) {
    act(() => { queryClient.setQueryData<AuthUser>(SESSION_QUERY_KEY, user); });
  }
  const alice: AuthUser = { id: 42, email: 'alice@example.com', name: 'Alice', role: 'admin' };
  function type(label: string, value: string) {
    act(() => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); });
  }

  async function renderWithUnsavedChanges() {
    signIn(alice);
    const rendered = await renderForm();
    type('compose-input', 'image: mine');
    fireEvent.click(screen.getByRole('tab', { name: /Secrets/ }));
    type('secret-input', 'sekret');
    return rendered;
  }

  it.each<[string, AuthUser]>([
    ['a different user signs in', { id: 43, email: 'bo@example.com', name: 'Bo', role: 'operator' }],
    ['a different user signs in with a role that cannot save', { id: 44, email: 'vera@example.com', name: 'Vera', role: 'viewer' }],
    ['the same user comes back with a role that cannot save', { ...alice, role: 'viewer' }],
  ])('drops the unsaved changes and loads the page again when %s', async (_case, user) => {
    const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
    const { rerenderWith } = await renderWithUnsavedChanges();
    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    act(endSession);
    rerenderWith(detail);
    expect(reload).not.toHaveBeenCalled();

    signIn(user);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(screen.queryAllByLabelText(/-input$/)).toHaveLength(0);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('alertdialog')).toHaveLength(0);
    expect(mockShowToast).not.toHaveBeenCalled();
    reload.mockRestore();
  });

  it('keeps unsaved changes and secrets when the same user comes back with a role that can still save', async () => {
    const reload = spyOn(window.location, 'reload').mockImplementation(() => {});
    const { rerenderWith } = await renderWithUnsavedChanges();
    act(endSession);
    rerenderWith(detail);
    signIn({ ...alice, role: 'operator' });
    await waitFor(() => expect(screen.queryAllByRole('alertdialog')).toHaveLength(0));
    expect(screen.getByLabelText<HTMLInputElement>('secret-input').value).toBe('sekret');
    fireEvent.click(screen.getByRole('tab', { name: /Compose/ }));
    expect(screen.getByLabelText<HTMLInputElement>('compose-input').value).toBe('image: mine');
    expect(reload).not.toHaveBeenCalled();
    reload.mockRestore();
  });

  it('deleting the stack navigates away and bypasses the guard', async () => {
    await renderForm();
    // Dirty the draft so the guard would otherwise block.
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'confirm-delete' })); });

    expect(navigateSpy).toHaveBeenCalledWith({ to: '/stacks' });
    // Bypass flag is set, so the blocker no longer blocks the delete navigation.
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(false);
  });

  it('ignores a second Deploy click while a deploy is already in flight', async () => {
    let resolveDeploy!: (value: { deployId: number; status: 'succeeded'; logs: string }) => void;
    mockTriggerDeploy.mockImplementationOnce(() => new Promise((resolve) => { resolveDeploy = resolve; }));
    await renderForm();

    fireEvent.click(screen.getByRole('button', { name: 'action-deploy' }));
    await waitFor(() => expect(screen.getByTestId('is-deploying').textContent).toBe('true'));

    fireEvent.click(screen.getByRole('button', { name: 'action-deploy' }));
    expect(mockTriggerDeploy).toHaveBeenCalledTimes(1);

    await act(async () => { resolveDeploy({ deployId: nextDeployId++, status: 'succeeded', logs: '' }); });
  });

  it('deploys immediately when there are no unsaved changes', async () => {
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockShowToast).toHaveBeenCalledWith('Deploy of host1/web succeeded', 'success');
  });

  it('drops a teardown confirmed after a deploy has started', async () => {
    const historyKey = [...DEPLOY_HISTORY_QUERY_KEY, 'web'];
    const { queryClient } = await renderForm();
    await waitFor(() => expect(queryClient.getQueryData(historyKey)).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: 'action-teardown' }));

    act(() => { queryClient.setQueryData(historyKey, [deployRecord({ status: 'in_progress' })]); });
    await waitFor(() => expect(screen.getByTestId('active-deploy').textContent).toBe('in_progress:deploy'));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Teardown' })); });
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('warns before deploying with unsaved changes and deploys on confirm', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-deploy' }));
    // Deploy is held until the warning is confirmed.
    expect(screen.getByRole('heading', { name: 'Deploy with unsaved changes?' })).toBeDefined();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Deploy anyway' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
  });

  it('does not deploy when the unsaved-changes warning is cancelled', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-deploy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('updates immediately when there are no unsaved changes', async () => {
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockTriggerDeploy).toHaveBeenCalledWith({
      data: { stack: 'web', host: 'host1', action: 'update', forceRecreate: undefined },
    });
    expect(mockShowToast).toHaveBeenCalledWith('Image update of host1/web succeeded', 'success');
  });

  it('warns before updating with unsaved changes and updates on confirm', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-update' }));
    expect(screen.getByRole('heading', { name: 'Update images with unsaved changes?' })).toBeDefined();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update anyway' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
  });

  it('runs a pre-update check before dispatching the update', async () => {
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));
    const firstCall = (mockCheckImageUpdates.mock.calls as unknown as { data: Record<string, unknown> }[][])[0][0];
    expect(firstCall.data.stack).toBe('web');
    expect(firstCall.data.host).toBe('host1');
    expect(firstCall.data.beforeUpdate).toBe(true);
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
  });

  it('aborts the update without a deploy row when the check reports failures', async () => {
    mockCheckImageUpdates.mockImplementation(() =>
      Promise.resolve({ summaries: [], checked: 2, failed: 2 }));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    expect(mockShowToast.mock.calls[0][0]).toContain("Couldn't verify the latest version for 2 images");
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('updates a stack with an image that the registry does not show, such as a private one', async () => {
    const image: ImageUpdateSummary = { image: 'me/private:1', currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null };
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
      summaries: [{ ...image, updateAvailable: null, error: 'no public image', imageNotFound: true }],
      checked: 0,
      failed: 1,
    }));
    const { queryClient } = await renderForm();
    act(() => { queryClient.setQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, 'host1', 'web'], [image]); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1);
  });

  it('refuses an update while the repository is missing, before it asks the registry', async () => {
    mockCheckImageUpdates.mockClear();
    mockGetStackDetail.mockImplementationOnce(() => Promise.reject(new TaggedServerError('stacks_repository_missing', 'refused')));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => { expect(mockShowToast.mock.calls).toEqual([[STACKS_ACTION_REFUSED_MESSAGE, 'error']]); });
    expect(mockCheckImageUpdates).not.toHaveBeenCalled();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('aborts the update when the pre-update check request rejects', async () => {
    mockCheckImageUpdates.mockImplementation(() => Promise.reject(new Error('network down')));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    const message = mockShowToast.mock.calls[0][0];
    expect(message).toContain('Update check failed');
    expect(message).toContain('network down');
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('asks for a confirming click when the check finds the verdict moved', async () => {
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
      summaries: [{ image: 'nginx:1', currentTag: '1', latestMatchingTag: '1.26', latestOverallTag: '1.26', updateAvailable: true, sourceRepo: null, error: null }],
      checked: 1,
      failed: 0,
    }));
    const { queryClient } = await renderForm();
    act(() => {
      queryClient.setQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, 'host1', 'web'], [
        { image: 'nginx:1', currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      ]);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));
    const message = mockShowToast.mock.calls[0][0];
    expect(message).toContain('Image update targets changed since the last check');
    expect(message).toContain('click Update images again');
    expect(mockTriggerDeploy).not.toHaveBeenCalled();

    // The panel query was invalidated with fresh data; the confirming click
    // dispatches without re-running the check.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1);
  });

  it('re-runs the check when the confirming click comes after the confirmation window', async () => {
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
      summaries: [{ image: 'nginx:1', currentTag: '1', latestMatchingTag: '1.26', latestOverallTag: '1.26', updateAvailable: true, sourceRepo: null, error: null }],
      checked: 1,
      failed: 0,
    }));
    const { queryClient } = await renderForm();
    act(() => {
      queryClient.setQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, 'host1', 'web'], [
        { image: 'nginx:1', currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      ]);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));

    const realNow = Date.now;
    Date.now = () => realNow() + 31_000;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    Date.now = realNow;
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(2));
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it.each([
    ['deploy', ['action-deploy']],
    ['teardown', ['action-teardown', 'Teardown']],
  ])('clears the stale-verdict confirmation when a %s runs in between', async (action, presses) => {
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
      summaries: [{ image: 'nginx:1', currentTag: '1', latestMatchingTag: '1.26', latestOverallTag: '1.26', updateAvailable: true, sourceRepo: null, error: null }],
      checked: 1,
      failed: 0,
    }));
    const { queryClient } = await renderForm();
    act(() => {
      queryClient.setQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, 'host1', 'web'], [
        { image: 'nginx:1', currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null },
      ]);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1));

    for (const name of presses) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    }
    await waitFor(() => expect((mockTriggerDeploy.mock.calls[0][0] as { data: { action: string } }).data.action).toBe(action));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(2));
  });

  it('dispatches without a confirming click when the check matches the panel data', async () => {
    mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
      summaries: [{ image: 'nginx:1', currentTag: '1', latestMatchingTag: '1.26', latestOverallTag: '1.26', updateAvailable: true, sourceRepo: null, error: null }],
      checked: 1,
      failed: 0,
    }));
    const { queryClient } = await renderForm();
    act(() => {
      queryClient.setQueryData<ImageUpdateSummary[]>([...IMAGE_UPDATE_INFO_QUERY_KEY, 'host1', 'web'], [
        { image: 'nginx:1', currentTag: '1', latestMatchingTag: '1.26', latestOverallTag: '1.26', updateAvailable: true, sourceRepo: null, error: null },
      ]);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1);
    const staleToasts = mockShowToast.mock.calls.filter((call) => String(call[0]).includes('Image update targets changed'));
    expect(staleToasts).toHaveLength(0);
  });

  it('drops a confirmed update when a deploy became active while the warning was open', async () => {
    const { queryClient } = await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-update' }));
    expect(screen.getByRole('heading', { name: 'Update images with unsaved changes?' })).toBeDefined();

    act(() => {
      queryClient.setQueryData([...DEPLOY_HISTORY_QUERY_KEY, 'web'], [deployRecord({ id: 9, status: 'in_progress' })]);
    });
    await waitFor(() => expect(screen.getByTestId('active-deploy').textContent).toBe('in_progress:deploy'));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update anyway' })); });
    expect(screen.queryByRole('heading', { name: 'Update images with unsaved changes?' })).toBeNull();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('does not update when the unsaved-changes warning is cancelled', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'action-update' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('recreates through the deploy mutation with forceRecreate true when there are no unsaved changes', async () => {
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Containers/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'containers-recreate' })); });

    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockTriggerDeploy).toHaveBeenCalledWith({
      data: { stack: 'web', host: 'host1', action: 'deploy', forceRecreate: true },
    });
  });

  it('warns before recreating with unsaved changes using recreate-specific copy, and recreates on confirm', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('tab', { name: /Containers/ }));
    fireEvent.click(screen.getByRole('button', { name: 'containers-recreate' }));
    expect(screen.getByRole('heading', { name: 'Recreate with unsaved changes?' })).toBeDefined();
    expect(screen.getByText(/this recreates all containers from the last saved compose/i)).toBeDefined();
    expect(mockTriggerDeploy).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Recreate anyway' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockTriggerDeploy).toHaveBeenCalledWith({
      data: { stack: 'web', host: 'host1', action: 'deploy', forceRecreate: true },
    });
  });

  it('does not recreate when the unsaved-changes warning is cancelled', async () => {
    await renderForm();
    act(() => { fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'image: redis' } }); });
    await waitFor(() => expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true));

    fireEvent.click(screen.getByRole('tab', { name: /Containers/ }));
    fireEvent.click(screen.getByRole('button', { name: 'containers-recreate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockTriggerDeploy).not.toHaveBeenCalled();
  });

  it('surfaces a toast when an update fails', async () => {
    mockTriggerDeploy.mockImplementation(() => Promise.reject(new Error('update failed')));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('update failed', 'error'));
  });

  it('surfaces a toast when a deploy fails (request rejects)', async () => {
    mockTriggerDeploy.mockImplementation(() => Promise.reject(new Error('deploy failed')));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('deploy failed', 'error'));
  });

  it('formats a failed outcome when the deploy request resolves with status failed', async () => {
    mockTriggerDeploy.mockImplementation(() => Promise.resolve({ deployId: nextDeployId++, status: 'failed' as const, logs: 'image not found' }));
    await renderForm();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Deploy of host1/web failed: image not found', 'error'));
  });

  it('approves and rejects pending deploys from the deploys panel', async () => {
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'approve' })); });
    await waitFor(() => expect(mockResumeDeploy).toHaveBeenCalledWith({ data: { deployId: 7 } }));
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Deploy of host1/web succeeded', 'success'));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'reject' })); });
    await waitFor(() => expect(mockRejectDeploy).toHaveBeenCalledWith({ data: { deployId: 7 } }));
  });

  it('formats a failed outcome when the approve request resolves with status failed', async () => {
    mockResumeDeploy.mockImplementation(() => Promise.resolve({ deployId: nextResumeDeployId++, status: 'failed' as const, logs: 'agent down' }));
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'approve' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Deploy of host1/web failed: agent down', 'error'));
  });

  it('cross-source dedupe through the real gate: a pre-claim suppresses the mutation toast, and the mutation claiming first suppresses a later check for the same id', async () => {
    const { deployToastGate } = await import('@/lib/stacks/deploy-outcome-toast');
    await renderForm();

    const preClaimedId = nextDeployId;
    deployToastGate.claim(preClaimedId);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockShowToast).not.toHaveBeenCalledWith('Deploy of host1/web succeeded', 'success');

    mockShowToast.mockClear();
    const secondId = nextDeployId;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-deploy' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Deploy of host1/web succeeded', 'success'));
    expect(deployToastGate.shouldToast(secondId)).toBe(false);
  });

  it('does not consume the gate on an in_progress trigger ack, leaving the terminal toast to the stream', async () => {
    const { deployToastGate } = await import('@/lib/stacks/deploy-outcome-toast');
    mockTriggerDeploy.mockImplementation(() => Promise.resolve({ deployId: 810001, status: 'in_progress' as DeployStatus, logs: 'Image update started' }));
    await renderForm();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'action-update' })); });
    await waitFor(() => expect(mockTriggerDeploy).toHaveBeenCalledTimes(1));
    expect(mockShowToast).not.toHaveBeenCalled();

    // The one-shot gate is untouched, so the stream terminal frame can still toast.
    expect(deployToastGate.shouldToast(810001)).toBe(true);
  });

  it('never touches the gate on an in_progress approve ack, leaving the terminal toast to the stream', async () => {
    const { deployToastGate } = await import('@/lib/stacks/deploy-outcome-toast');
    mockResumeDeploy.mockImplementation(() => Promise.resolve({ deployId: 810002, status: 'in_progress' as DeployStatus, logs: 'Image update started' }));
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'approve' })); });
    await waitFor(() => expect(mockResumeDeploy).toHaveBeenCalledWith({ data: { deployId: 7 } }));
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(deployToastGate.shouldToast(810002)).toBe(true);
  });

  it('reports rollback outcomes via toast, and loads the saved compose file again', async () => {
    const { queryClient } = await renderForm();
    const savedCompose = () => queryClient.getQueryState(['stack-detail', 'web']);
    queryClient.setQueryData(['stack-detail', 'web'], detail);
    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));

    fireEvent.click(screen.getByRole('button', { name: 'rollback-ok' }));
    expect(mockShowToast).toHaveBeenCalledWith('Rollback of host1/web succeeded', 'success');
    expect(savedCompose()?.isInvalidated).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'rollback-err' }));
    expect(mockShowToast).toHaveBeenCalledWith('rollback boom', 'error');
  });

  it('shows a viewer Stack settings disabled with the role reason, and a click opens nothing', async () => {
    seedSession('viewer');
    await renderForm();
    const settings = screen.getByRole('button', { name: 'stack settings' });
    expect(settings.getAttribute('aria-disabled')).toBe('true');
    expect(roleReasonOf(settings)).toBe(VIEWER_DENIED_COPY);
    fireEvent.click(settings);
    await setupUser().hover(settings);
    expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY);
    expect(screen.queryByRole('button', { name: 'settings-save' })).toBeNull();
  });

  it('shows a viewer the Secrets tab disabled with the secrets reason, and selecting it loads no secrets', async () => {
    expect(SECRETS_DENIED_COPY).toBe("Your role cannot see this stack's secrets. Ask an operator or admin.");
    seedSession('viewer');
    await renderForm();
    const user = setupUser();
    const secrets = screen.getByRole('tab', { name: /Secrets/ });
    expect(secrets.hasAttribute('data-disabled')).toBe(true);
    expect(secrets.getAttribute('aria-disabled')).toBe('true');
    expect(roleReasonOf(secrets)).toBe(SECRETS_DENIED_COPY);
    expect(secrets.closest('[data-slot="role-gate"]')).toBeNull();
    fireEvent.click(secrets);
    await user.hover(secrets);
    expect(await findOpenTooltip()).toBe(SECRETS_DENIED_COPY);
    expect(screen.queryByLabelText('secret-input')).toBeNull();
  });

  it.each(['admin', 'operator'] as const)('lets an %s open the Secrets tab', async (role) => {
    seedSession(role);
    await renderForm();
    fireEvent.click(screen.getByRole('tab', { name: /Secrets/ }));
    expect(await screen.findByLabelText('secret-input')).toBeDefined();
  });

  it('lets an operator open Stack settings', async () => {
    seedSession('operator');
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'stack settings' }));
    expect(await screen.findByRole('button', { name: 'settings-save' })).toBeDefined();
  });

  it('saves stack settings from the settings dialog', async () => {
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'stack settings' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings-save' })); });

    await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledWith({
      data: { stackName: 'web', host: 'host2', autoDeploy: true },
    }));
    expect(mockShowToast).toHaveBeenCalledWith('Stack settings updated', 'success');
  });

  it('surfaces toasts on approve, reject, and settings failures', async () => {
    mockResumeDeploy.mockImplementation(() => Promise.reject(new Error('approve failed')));
    mockRejectDeploy.mockImplementation(() => Promise.reject(new Error('reject failed')));
    mockUpdateSettings.mockImplementation(() => Promise.reject(new Error('settings failed')));
    await renderForm();

    fireEvent.click(screen.getByRole('tab', { name: /Deploys/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'approve' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('approve failed', 'error'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'reject' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('reject failed', 'error'));

    fireEvent.click(screen.getByRole('button', { name: 'stack settings' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'settings-save' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('settings failed', 'error'));
  });

  it('surfaces a toast when deletion fails', async () => {
    mockDeleteStack.mockImplementation(() => Promise.reject(new Error('delete failed')));
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'confirm-delete' })); });
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('delete failed', 'error'));
  });

  it.each([
    ['the repository is missing', new TaggedServerError('stacks_repository_missing', 'refused'), STACKS_ACTION_REFUSED_MESSAGE],
    ['the dashboard does not answer', new TypeError('Failed to fetch'), DASHBOARD_UNREACHABLE_MESSAGE],
    ['the read fails on the server', new Error('database is down'), STACK_DELETE_FAILED_MESSAGE],
  ])('starts no delete and keeps the page and its edits when %s', async (_label, failure, message) => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    mockGetStackDetail.mockImplementationOnce(() => Promise.reject(failure));
    await renderForm();
    fireEvent.change(screen.getByLabelText('compose-input'), { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'confirm-delete' })); });

    await waitFor(() => { expect(mockShowToast.mock.calls).toEqual([[message, 'error']]); });
    errorSpy.mockRestore();
    expect(mockDeleteStack).not.toHaveBeenCalled();
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'confirm-delete' })).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('compose-input').value).toBe('edited');
    expect(capturedBlockerOpts?.shouldBlockFn()).toBe(true);
  });

  it('keeps the dialog busy during the read, then leaves without waiting for the delete', async () => {
    let finishRead = () => {};
    mockGetStackDetail.mockImplementationOnce(() => new Promise((resolve) => { finishRead = () => { resolve(null); }; }));
    mockDeleteStack.mockImplementation(() => new Promise(() => {}));
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'confirm-delete' }));

    await waitFor(() => { expect(screen.getByRole('button', { name: 'confirm-delete' }).hasAttribute('disabled')).toBe(true); });
    expect(navigateSpy).not.toHaveBeenCalled();
    expect(mockDeleteStack).not.toHaveBeenCalled();

    await act(async () => { finishRead(); });
    await waitFor(() => { expect(navigateSpy.mock.calls).toEqual([[{ to: '/stacks' }]]); });
    expect(mockDeleteStack).toHaveBeenCalledTimes(1);
  });

  it('fires no optimistic toast for a teardown-pending delete: the stream outcome owns it', async () => {
    mockDeleteStack.mockImplementation(() => Promise.resolve({ status: 'teardown-pending', deployId: 5 }));
    await renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'action-delete' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'confirm-delete' })); });
    await waitFor(() => expect(mockDeleteStack).toHaveBeenCalledTimes(1));
    expect(mockShowToast).not.toHaveBeenCalled();
  });
});
