import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session';
import { setupUser } from '@/lib/test/user-event';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { mockModule } from '@/lib/test/mock-module';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import type { StackDriftReport, StackSummary } from '@/types/stacks';

const mockNavigate = mock(() => {});
const mockCreateStack = mock(() => Promise.resolve({}));
const mockScanDrift = mock((): Promise<StackDriftReport> => Promise.resolve({
  items: [],
  summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
  scanErrors: [],
  hostAnomalies: [],
}));
const mockResolveDrift = mock(() => Promise.resolve({}));

let listProps: { stacks: StackSummary[]; hosts: string[] } = { stacks: [], hosts: ['server-1'] };
let mockStatusMap = new Map<string, { containers: { status: string }[] }>();

mock.module('@/components/stacks/stacks-context', () => ({
  useStackStatusContext: () => ({ statusMap: mockStatusMap, deployVersion: 0 }),
}));

mockModule<typeof import('@tanstack/react-router')>('@tanstack/react-router', (real) => ({ ...real, 
  useNavigate: () => mockNavigate,
}));

mockModule<typeof import('@/data/stacks/functions')>('@/data/stacks/functions', (real) => ({ ...real, 
  createStack: mockCreateStack,
  scanDrift: mockScanDrift,
  resolveDrift: mockResolveDrift,
}));

let mockCanWrite = true;
mockModule<typeof import('@/hooks/useAuth')>('@/hooks/useAuth', (real) => ({ ...real, 
  useCanWrite: () => mockCanWrite,
}));

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

const { default: StacksOverview } = await import('@/components/stacks/StacksOverview');

const stackOn = (host: string, name: string): StackSummary => ({
  host,
  name,
  syncStatus: 'in_sync',
  deployMode: 'manual',
  lastDeployAt: null,
  lastDeployStatus: null,
  containerCount: 0,
  icon: null,
});

beforeEach(() => {
  mockNavigate.mockClear();
  mockCreateStack.mockClear();
  mockScanDrift.mockClear();
  mockCanWrite = true;
  listProps = { stacks: [], hosts: ['server-1'] };
  mockStatusMap = new Map();
});

beforeEach(() => {
  seedSession('admin');
});

describe('StacksOverview', () => {
  it('renders empty state with message and New stack button', () => {
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    expect(screen.getByText('No stacks yet.')).toBeDefined();
    expect(screen.getByRole('button', { name: /New stack/i })).toBeDefined();
  });

  it('renders host summary cards and New stack button when stacks exist', () => {
    listProps = {
      stacks: [stackOn('server-1', 'app-web')],
      hosts: ['server-1'],
    };
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    expect(screen.getByText('server-1')).toBeDefined();
    expect(screen.getByRole('button', { name: /New stack/i })).toBeDefined();
  });

  it.each([false, true])('shows a viewer New stack disabled with the role reason, and a click opens nothing (stacks exist: %p)', async (hasStacks) => {
    seedSession('viewer');
    mockCanWrite = false;
    if (hasStacks) listProps = { stacks: [stackOn('server-1', 'app-web')], hosts: ['server-1'] };
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    const newStack = screen.getByRole('button', { name: /New stack/i });
    expect(newStack.getAttribute('aria-disabled')).toBe('true');
    expect(roleReasonOf(newStack)).toBe(VIEWER_DENIED_COPY);
    fireEvent.click(newStack);
    await setupUser().hover(newStack);
    expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY);
    expect(screen.queryByLabelText('Stack Name')).toBeNull();
    expect(mockCreateStack).not.toHaveBeenCalled();
  });

  it('lets an operator open New stack', () => {
    seedSession('operator');
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    expect(screen.getByLabelText('Stack Name')).toBeDefined();
  });

  it('clicking New stack opens the create dialog', () => {
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    expect(screen.getByLabelText('Stack Name')).toBeDefined();
  });

  it('drops a prior error when the dialog is closed and opened again', async () => {
    mockCreateStack.mockRejectedValueOnce(new Error('stack already exists'));
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    await waitFor(() => expect(screen.getByText('The stack could not be created. Try again.')).toBeDefined());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));

    expect(await screen.findByLabelText('Stack Name')).toBeDefined();
    expect(screen.queryByText('The stack could not be created. Try again.')).toBeNull();
  });

  it('puts a stack name the server says is taken under the name field, without the server text', async () => {
    mockCreateStack.mockRejectedValueOnce(new TaggedServerError('name_taken', 'A stack named "mystack" already exists. Choose another name.', 'stackName'));
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    const message = await screen.findByText('A stack with this name already exists. Choose another name.');
    expect(message.id).toBe(screen.getByLabelText('Stack Name').getAttribute('aria-describedby') ?? '');
    expect(screen.queryByText(/A stack named "mystack"/)).toBeNull();
  });

  it('names the field the server input check refused, by its label', async () => {
    mockCreateStack.mockRejectedValueOnce(new TaggedServerError('invalid_input', 'The value for "stackName" was not accepted. Check it and try again.', 'stackName'));
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    expect(await screen.findByText('The value for "Stack name" was not accepted. Check it and try again.')).toBeDefined();
  });

  it('words a failed create for the user in the dialog, without the server text', async () => {
    mockCreateStack.mockRejectedValueOnce(new Error('network error'));
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));

    await waitFor(() => expect(screen.getByText('The stack could not be created. Try again.')).toBeDefined());
    expect(screen.queryByText('network error')).toBeNull();
  });

  it('words a non-Error rejection the same way', async () => {
    mockCreateStack.mockRejectedValueOnce('plain string error');
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));

    await waitFor(() => expect(screen.getByText('The stack could not be created. Try again.')).toBeDefined());
  });

  it('navigates to the new stack on successful creation', async () => {
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'new-app' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));

    await waitFor(() =>
      expect(mockNavigate).toHaveBeenCalledWith({
        to: '/stacks/$stackName',
        params: { stackName: 'new-app' },
      }),
    );
  });

  describe('creating a stack that the host already has', () => {
    const scanBeforeCreate: StackDriftReport = {
      items: [{ kind: 'untracked', host: 'server-1', stack: 'new-app', agentComposeHash: 'agent-hash' }],
      summary: { total: 1, ghost: 0, untracked: 1, content: 0 },
      scanErrors: [],
      hostAnomalies: [],
    };

    function createNewApp() {
      fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
      fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'new-app' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    }

    it('drops it from the untracked list', async () => {
      mockScanDrift.mockImplementationOnce(() => Promise.resolve(scanBeforeCreate));
      render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
      await screen.findByText('server-1/new-app');

      createNewApp();

      await waitFor(() => expect(screen.queryByText('server-1/new-app')).toBeNull());
    });

    it('scans again when the first scan is still running, and ignores that one', async () => {
      const firstScan = Promise.withResolvers<StackDriftReport>();
      mockScanDrift.mockImplementationOnce(() => firstScan.promise);
      render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

      createNewApp();
      await waitFor(() => expect(mockScanDrift).toHaveBeenCalledTimes(2));
      await act(async () => {
        firstScan.resolve(scanBeforeCreate);
        await firstScan.promise;
      });

      expect(screen.queryByText('server-1/new-app')).toBeNull();
    });
  });

  it('counts stacks and running containers per host', () => {
    listProps = {
      stacks: [
        stackOn('server-1', 'app-web'),
        stackOn('server-1', 'app-db'),
        stackOn('server-2', 'monitoring'),
      ],
      hosts: ['server-1', 'server-2'],
    };
    mockStatusMap = new Map([
      ['server-1/app-web', { containers: [{ status: 'running' }] }],
      ['server-1/app-db', { containers: [{ status: 'stopped' }] }],
      ['server-2/monitoring', { containers: [{ status: 'running' }] }],
    ]);
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    expect(screen.getByText(/2 stacks/)).toBeDefined();
    expect(screen.getByText(/1 stack /)).toBeDefined();
  });

  it('uses singular stack label for a host with exactly one stack', () => {
    listProps = {
      stacks: [stackOn('server-1', 'only-app')],
      hosts: ['server-1'],
    };
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    expect(screen.getByText(/1 stack /)).toBeDefined();
    expect(screen.queryByText(/1 stacks/)).toBeNull();
  });

  it('scans for drift when the session may deploy', async () => {
    mockScanDrift.mockClear();
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });
    await waitFor(() => expect(mockScanDrift).toHaveBeenCalled());
  });

  it('does not scan for drift or render the summary without deploy permission', async () => {
    mockCanWrite = false;
    mockScanDrift.mockClear();
    render(<StacksOverview {...listProps} />, { wrapper: createWrapper() });

    await waitFor(() => expect(screen.getByText('No stacks yet.')).toBeDefined());
    expect(mockScanDrift).not.toHaveBeenCalled();
    expect(screen.queryByText('Stack Drift')).toBeNull();
  });
});
