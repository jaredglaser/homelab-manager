import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session';
import { setupUser } from '@/lib/test/user-event';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys';
import type { StackDriftReport } from '@/types/stacks';
import { mockModule } from '@/lib/test/mock-module';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';

const mockNavigate = mock(() => {});
const mockCreateStack = mock(() => Promise.resolve({}));
const EMPTY_DRIFT_REPORT: StackDriftReport = {
  items: [],
  summary: { total: 0, ghost: 0, untracked: 0, content: 0 },
  scanErrors: [],
  hostAnomalies: [],
};
const mockScanDrift = mock(() => Promise.resolve(EMPTY_DRIFT_REPORT));
const mockResolveDrift = mock(() => Promise.resolve({}));

let mockListContext = {
  stacks: [] as { host: string; name: string }[],
  hosts: ['server-1'] as string[],
  isLoading: false,
};
let mockStatusMap = new Map<string, { containers: { status: string }[] }>();

mock.module('@/components/stacks/stacks-context', () => ({
  useStackListContext: () => mockListContext,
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

beforeEach(() => {
  mockNavigate.mockClear();
  mockCreateStack.mockClear();
  mockScanDrift.mockClear();
  mockCanWrite = true;
  mockListContext = { stacks: [], hosts: ['server-1'], isLoading: false };
  mockStatusMap = new Map();
});

beforeEach(() => {
  seedSession('admin');
});

describe('StacksOverview', () => {
  it('renders loading state', () => {
    mockListContext = { stacks: [], hosts: [], isLoading: true };
    render(<StacksOverview />, { wrapper: createWrapper() });
    expect(screen.getByText('Loading stacks...')).toBeDefined();
  });

  it('renders empty state with message and New stack button', () => {
    render(<StacksOverview />, { wrapper: createWrapper() });
    expect(screen.getByText('No stacks yet.')).toBeDefined();
    expect(screen.getByRole('button', { name: /New stack/i })).toBeDefined();
  });

  it('reloads the stack list along with the drift report on Refresh', async () => {
    const loadStacks = mock(() => Promise.resolve([]));
    function StackList() {
      useQuery({ queryKey: STACKS_QUERY_KEY, queryFn: loadStacks });
      return <StacksOverview />;
    }
    mockScanDrift.mockResolvedValue({ ...EMPTY_DRIFT_REPORT, repositoryError: 'the repository is empty' });
    try {
      render(<StackList />, { wrapper: createWrapper() });
      await screen.findByText('the repository is empty');
      expect(loadStacks).toHaveBeenCalledTimes(1);

      await setupUser().click(screen.getByRole('button', { name: 'Refresh' }));

      await waitFor(() => expect(loadStacks).toHaveBeenCalledTimes(2));
      expect(mockScanDrift).toHaveBeenCalledTimes(2);
    } finally {
      mockScanDrift.mockResolvedValue(EMPTY_DRIFT_REPORT);
    }
  });

  it('renders host summary cards and New stack button when stacks exist', () => {
    mockListContext = {
      stacks: [{ host: 'server-1', name: 'app-web' }],
      hosts: ['server-1'],
      isLoading: false,
    };
    render(<StacksOverview />, { wrapper: createWrapper() });
    expect(screen.getByText('server-1')).toBeDefined();
    expect(screen.getByRole('button', { name: /New stack/i })).toBeDefined();
  });

  it.each([false, true])('shows a viewer New stack disabled with the role reason, and a click opens nothing (stacks exist: %p)', async (hasStacks) => {
    seedSession('viewer');
    mockCanWrite = false;
    if (hasStacks) mockListContext = { stacks: [{ host: 'server-1', name: 'app-web' }], hosts: ['server-1'], isLoading: false };
    render(<StacksOverview />, { wrapper: createWrapper() });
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
    render(<StacksOverview />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    expect(screen.getByLabelText('Stack Name')).toBeDefined();
  });

  it('clicking New stack opens the create dialog', () => {
    render(<StacksOverview />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    expect(screen.getByLabelText('Stack Name')).toBeDefined();
  });

  it('drops a prior error when the dialog is closed and opened again', async () => {
    mockCreateStack.mockRejectedValueOnce(new Error('stack already exists'));
    render(<StacksOverview />, { wrapper: createWrapper() });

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
    render(<StacksOverview />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    const message = await screen.findByText('A stack with this name already exists. Choose another name.');
    expect(message.id).toBe(screen.getByLabelText('Stack Name').getAttribute('aria-describedby') ?? '');
    expect(screen.queryByText(/A stack named "mystack"/)).toBeNull();
  });

  it('names the field the server input check refused, by its label', async () => {
    mockCreateStack.mockRejectedValueOnce(new TaggedServerError('invalid_input', 'The value for "stackName" was not accepted. Check it and try again.', 'stackName'));
    render(<StacksOverview />, { wrapper: createWrapper() });
    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));
    expect(await screen.findByText('The value for "Stack name" was not accepted. Check it and try again.')).toBeDefined();
  });

  it('words a failed create for the user in the dialog, without the server text', async () => {
    mockCreateStack.mockRejectedValueOnce(new Error('network error'));
    render(<StacksOverview />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));

    await waitFor(() => expect(screen.getByText('The stack could not be created. Try again.')).toBeDefined());
    expect(screen.queryByText('network error')).toBeNull();
  });

  it('words a non-Error rejection the same way', async () => {
    mockCreateStack.mockRejectedValueOnce('plain string error');
    render(<StacksOverview />, { wrapper: createWrapper() });

    fireEvent.click(screen.getByRole('button', { name: /New stack/i }));
    fireEvent.change(screen.getByLabelText('Stack Name'), { target: { value: 'mystack' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Stack' }));

    await waitFor(() => expect(screen.getByText('The stack could not be created. Try again.')).toBeDefined());
  });

  it('navigates to the new stack on successful creation', async () => {
    render(<StacksOverview />, { wrapper: createWrapper() });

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

  it('counts stacks and running containers per host', () => {
    mockListContext = {
      stacks: [
        { host: 'server-1', name: 'app-web' },
        { host: 'server-1', name: 'app-db' },
        { host: 'server-2', name: 'monitoring' },
      ],
      hosts: ['server-1', 'server-2'],
      isLoading: false,
    };
    mockStatusMap = new Map([
      ['server-1/app-web', { containers: [{ status: 'running' }] }],
      ['server-1/app-db', { containers: [{ status: 'stopped' }] }],
      ['server-2/monitoring', { containers: [{ status: 'running' }] }],
    ]);
    render(<StacksOverview />, { wrapper: createWrapper() });

    expect(screen.getByText(/2 stacks/)).toBeDefined();
    expect(screen.getByText(/1 stack /)).toBeDefined();
  });

  it('uses singular stack label for a host with exactly one stack', () => {
    mockListContext = {
      stacks: [{ host: 'server-1', name: 'only-app' }],
      hosts: ['server-1'],
      isLoading: false,
    };
    render(<StacksOverview />, { wrapper: createWrapper() });
    expect(screen.getByText(/1 stack /)).toBeDefined();
    expect(screen.queryByText(/1 stacks/)).toBeNull();
  });

  it('scans for drift when the session may deploy', async () => {
    mockScanDrift.mockClear();
    render(<StacksOverview />, { wrapper: createWrapper() });
    await waitFor(() => expect(mockScanDrift).toHaveBeenCalled());
  });

  it('does not scan for drift or render the summary without deploy permission', async () => {
    mockCanWrite = false;
    mockScanDrift.mockClear();
    render(<StacksOverview />, { wrapper: createWrapper() });

    await waitFor(() => expect(screen.getByText('No stacks yet.')).toBeDefined());
    expect(mockScanDrift).not.toHaveBeenCalled();
    expect(screen.queryByText('Stack Drift')).toBeNull();
  });
});
