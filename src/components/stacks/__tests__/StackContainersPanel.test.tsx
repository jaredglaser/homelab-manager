import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { roleReasonOf, seedSession } from '@/lib/test/session';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import type { StackContainer } from '@/types/stacks';
import type { ImageChangelog, ImageUpdateSummary } from '@/types/image-updates';
import { mockModule } from '@/lib/test/mock-module';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';

mock.module('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: el }: { render: ReactElement }) => el,
  TooltipContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
}));

const mockControlStack = mock(async () => {});

const mockGetImageUpdateInfo = mock(
  async (_opts: { data: { stack: string; host: string } }) => [] as ImageUpdateSummary[],
);

const mockGetImageChangelog = mock(
  async (
    _opts: { data: { stack: string; host: string; image: string } },
  ): Promise<ImageChangelog> => ({
    image: '',
    sourceRepo: null,
    releases: [],
    error: null,
  }),
);

const mockCheckImageUpdates = mock(
  async (
    _opts: { data: { stack: string; host: string; image?: string } },
  ): Promise<{ summaries: ImageUpdateSummary[]; checked: number; changed: number; failed: number; changedImages?: string[] }> => ({
    summaries: [],
    checked: 0,
    changed: 0,
    failed: 0,
  }),
);

const mockToastSuccess = mock((_message: string) => {});
const mockToastError = mock((_message: string) => {});
const mockToastWarning = mock((_message: string) => {});

mockModule<typeof import('sonner')>('sonner', (real) => ({ ...real, 
  toast: { success: mockToastSuccess, error: mockToastError, warning: mockToastWarning },
}));

mockModule<typeof import('@/data/stacks/functions')>('@/data/stacks/functions', (real) => ({ ...real, 
  controlStack: mockControlStack,
  getImageUpdateInfo: mockGetImageUpdateInfo,
  getImageChangelog: mockGetImageChangelog,
  checkImageUpdates: mockCheckImageUpdates,
}));

mock.module('@/components/docker/ContainerLogViewer', () => ({
  default: ({ containerId }: { containerId: string }) => (
    <div data-testid="log-viewer">{containerId}</div>
  ),
}));

mock.module('@/components/docker/ContainerTerminal', () => ({
  default: ({ containerId, frozen }: { containerId: string; frozen: boolean }) => (
    <div data-testid="terminal-viewer" data-frozen={String(frozen)}>{containerId}</div>
  ),
}));

mockModule<typeof import('@/hooks/useDockerSettings')>('@/hooks/useDockerSettings', (real) => ({ ...real, 
  useDockerSettings: () => ({
    getContainerShell: () => undefined,
    setContainerShell: () => {},
  }),
}));

mockModule<typeof import('@/lib/constants/demo')>('@/lib/constants/demo', (real) => ({ ...real,  IS_DEMO_MODE: false }));

const { default: StackContainersPanel } = await import('@/components/stacks/StackContainersPanel');

const mockContainers: StackContainer[] = [
  { id: 'abc123', name: 'plex-web-1', status: 'running', image: 'plexinc/pms-docker', service: 'web', ports: [], mounts: [] },
  { id: 'def456', name: 'plex-db-1', status: 'exited', image: 'postgres:16', service: 'db', ports: [], mounts: [] },
];

const mockOnRecreate = mock(() => {});

const defaultProps = {
  containers: mockContainers,
  stackName: 'plex',
  host: 'server1',
  onRecreate: mockOnRecreate,
  isDeploying: false,
};

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

function renderPanel(props = defaultProps) {
  return render(<StackContainersPanel {...props} />, { wrapper: createWrapper() });
}

beforeEach(() => {
  seedSession('admin');
});

describe('StackContainersPanel', () => {
  beforeEach(() => {
    mockControlStack.mockClear();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    mockOnRecreate.mockClear();
    mockGetImageUpdateInfo.mockClear();
    mockGetImageChangelog.mockClear();
    mockCheckImageUpdates.mockClear();
    mockToastWarning.mockClear();
    mockGetImageUpdateInfo.mockImplementation(async () => []);
    mockGetImageChangelog.mockImplementation(async () => ({
      image: '',
      sourceRepo: null,
      releases: [],
      error: null,
    }));
  });

  const STACK_CONTROLS = ['Start', 'Stop', 'Restart', 'Recreate'];
  const SERVICE_CONTROLS = ['Start web', 'Stop web', 'Restart web', 'Start db', 'Stop db', 'Restart db'];

  it('shows a viewer the stack and service Start, Stop, Restart, Recreate and Terminal disabled with the role reason, and clicking them calls nothing', async () => {
    seedSession('viewer');
    renderPanel();
    for (const name of [...STACK_CONTROLS, ...SERVICE_CONTROLS]) {
      const button = screen.getByRole('button', { name });
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(roleReasonOf(button)).toBe(VIEWER_DENIED_COPY);
      fireEvent.click(button);
    }
    const terminals = screen.getAllByRole('button', { name: 'Terminal' });
    expect(terminals).toHaveLength(2);
    for (const terminal of terminals) {
      expect(terminal.getAttribute('aria-disabled')).toBe('true');
      expect(roleReasonOf(terminal)).toBe(VIEWER_DENIED_COPY);
      fireEvent.click(terminal);
    }

    // Logs opens for a viewer, so its awaited render shows the clicks above had their turn.
    fireEvent.click(screen.getAllByRole('button', { name: 'Logs' })[0]);
    await screen.findByTestId('log-viewer');
    expect(mockControlStack).not.toHaveBeenCalled();
    expect(screen.queryByText('Recreate plex?')).toBeNull();
    expect(screen.queryByTestId('terminal-viewer')).toBeNull();
    expect(mockOnRecreate).not.toHaveBeenCalled();
  });

  it.each(['admin', 'operator'] as const)('lets an %s open a service terminal', async (role) => {
    seedSession(role);
    renderPanel();
    const terminal = screen.getAllByRole('button', { name: 'Terminal' })[0];
    expect(terminal.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(terminal);
    expect((await screen.findByTestId('terminal-viewer')).textContent).toBe('abc123');
  });

  it.each(['admin', 'operator'] as const)('lets an %s run the stack and service controls and open Recreate', async (role) => {
    seedSession(role);
    renderPanel();
    for (const name of [...STACK_CONTROLS, ...SERVICE_CONTROLS]) {
      expect(screen.getByRole('button', { name }).getAttribute('aria-disabled')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(mockControlStack).toHaveBeenCalledWith({ data: { stack: 'plex', host: 'server1', action: 'stop', scope: 'stack' } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restart web' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'Restart web' }));
    await waitFor(() => expect(mockControlStack).toHaveBeenCalledWith({ data: { stack: 'plex', host: 'server1', action: 'restart', scope: 'service', service: 'web' } }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Recreate' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'Recreate' }));
    expect(await screen.findByText('Recreate plex?')).toBeDefined();
  });

  it('renders container names and statuses', () => {
    renderPanel();
    expect(screen.getByText('plex-web-1')).toBeDefined();
    expect(screen.getByText('running')).toBeDefined();
    expect(screen.getByText('plex-db-1')).toBeDefined();
    expect(screen.getByText('exited')).toBeDefined();
  });

  it('renders stack-level Start, Stop, Restart buttons', () => {
    renderPanel();
    expect(screen.getByRole('button', { name: /^start$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^stop$/i })).toBeDefined();
    expect(screen.getByRole('button', { name: /^restart$/i })).toBeDefined();
  });

  it('calls controlStack with scope:stack when stack-level Start is clicked', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^start$/i }));
    await waitFor(() => expect(mockControlStack).toHaveBeenCalledTimes(1));
    const firstCall = (mockControlStack.mock.calls as unknown as { data: Record<string, unknown> }[][])[0][0];
    expect(firstCall.data.action).toBe('start');
    expect(firstCall.data.scope).toBe('stack');
    expect(firstCall.data.stack).toBe('plex');
    expect(firstCall.data.host).toBe('server1');
  });

  it('calls controlStack with scope:service when per-service restart is clicked', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^restart web$/i }));
    await waitFor(() => expect(mockControlStack).toHaveBeenCalledTimes(1));
    const firstCall = (mockControlStack.mock.calls as unknown as { data: Record<string, unknown> }[][])[0][0];
    expect(firstCall.data.action).toBe('restart');
    expect(firstCall.data.scope).toBe('service');
    expect(firstCall.data.service).toBe('web');
  });

  it('shows empty state when no containers', () => {
    renderPanel({ ...defaultProps, containers: [] });
    expect(screen.getByText(/no containers/i)).toBeDefined();
  });

  it('opens log modal when Logs button is clicked', () => {
    renderPanel();
    const logsBtn = screen.getAllByRole('button', { name: /^logs$/i })[0];
    fireEvent.click(logsBtn);
    expect(screen.getByTestId('log-viewer')).toBeDefined();
    expect(screen.getByTestId('log-viewer').textContent).toBe('abc123');
  });

  it('opens terminal modal when Terminal button is clicked', () => {
    renderPanel();
    const terminalBtn = screen.getAllByRole('button', { name: /^terminal$/i })[0];
    fireEvent.click(terminalBtn);
    expect(screen.getByTestId('terminal-viewer')).toBeDefined();
    expect(screen.getByTestId('terminal-viewer').textContent).toBe('abc123');
  });

  it('closes log modal when close button is clicked', () => {
    renderPanel();
    fireEvent.click(screen.getAllByRole('button', { name: /^logs$/i })[0]);
    expect(screen.getByTestId('log-viewer')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(screen.queryByTestId('log-viewer')).toBeNull();
  });

  it('shows error toast when controlStack rejects', async () => {
    mockControlStack.mockRejectedValueOnce(new Error('agent unreachable'));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^start$/i }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const message = mockToastError.mock.calls[0][0];
    expect(message).toContain('Failed to start');
    expect(message).toContain('agent unreachable');
  });

  it('shows success toast with past-tense message when controlStack resolves', async () => {
    mockControlStack.mockResolvedValueOnce(undefined);
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^start$/i }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    const message = mockToastSuccess.mock.calls[0][0];
    expect(message).toContain('plex');
    expect(message).toContain('started');
    expect(message).toContain('successfully');
  });

  it('disables all control buttons while mutation is pending', async () => {
    let resolveControl!: () => void;
    mockControlStack.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveControl = resolve; })
    );
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^start$/i }));

    await waitFor(() => {
      ['Start', 'Stop', 'Restart',
        'Start web', 'Stop web', 'Restart web',
        'Start db', 'Stop db', 'Restart db',
      ].forEach((label) => {
        expect(screen.getByRole('button', { name: label })).toHaveProperty('disabled', true);
      });
    });

    resolveControl();
  });

  it('disables stack-level buttons when containers list is empty', () => {
    renderPanel({ ...defaultProps, containers: [] });
    expect(screen.getByRole('button', { name: 'Start' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Stop' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Restart' })).toHaveProperty('disabled', true);
  });

  it('passes frozen=false to ContainerTerminal for a running container', () => {
    renderPanel();
    fireEvent.click(screen.getAllByRole('button', { name: /^terminal$/i })[0]);
    expect(screen.getByTestId('terminal-viewer').getAttribute('data-frozen')).toBe('false');
  });

  it('passes frozen=true to ContainerTerminal for a stopped container', () => {
    renderPanel();
    fireEvent.click(screen.getAllByRole('button', { name: /^terminal$/i })[1]);
    expect(screen.getByTestId('terminal-viewer').getAttribute('data-frozen')).toBe('true');
  });

  it('hides per-service control buttons when service is null', () => {
    const containersWithNullService: StackContainer[] = [
      { id: 'xyz789', name: 'orphan-1', status: 'running', image: 'alpine', service: null, ports: [], mounts: [] },
    ];
    renderPanel({ ...defaultProps, containers: containersWithNullService });
    expect(screen.queryByRole('button', { name: /^start orphan/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^stop orphan/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /^restart orphan/i })).toBeNull();
  });

  it('renders the Recreate button enabled at zero containers, unlike Start', () => {
    renderPanel({ ...defaultProps, containers: [] });
    expect(screen.getByRole('button', { name: 'Start' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Recreate' })).toHaveProperty('disabled', false);
  });

  it('disables the Recreate button while isDeploying is true', () => {
    renderPanel({ ...defaultProps, isDeploying: true });
    expect(screen.getByRole('button', { name: 'Recreate' })).toHaveProperty('disabled', true);
  });

  it('disables Start/Stop/Restart while isDeploying is true even though controlMutation is idle', () => {
    renderPanel({ ...defaultProps, isDeploying: true });
    expect(screen.getByRole('button', { name: 'Start' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Stop' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Restart' })).toHaveProperty('disabled', true);
  });

  it('disables Recreate while a control mutation is pending even though isDeploying is false', async () => {
    let resolveControl!: () => void;
    mockControlStack.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveControl = resolve; })
    );
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /^start$/i }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Recreate' })).toHaveProperty('disabled', true);
    });

    resolveControl();
  });

  it('shows a confirmation dialog stating the recreate/removal behavior when Recreate is clicked', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Recreate' }));
    expect(screen.getByRole('heading', { name: 'Recreate plex?' })).toBeDefined();
    expect(screen.getByText(/recreates all containers in this stack from the current images/i)).toBeDefined();
    expect(screen.getByText(/removes any containers with the same name even if they belong to other compose projects/i)).toBeDefined();
    expect(mockOnRecreate).not.toHaveBeenCalled();
  });

  it('fires onRecreate when the confirmation dialog is confirmed', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Recreate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Recreate now' }));
    expect(mockOnRecreate).toHaveBeenCalledTimes(1);
  });

  it('does not fire onRecreate when the confirmation dialog is cancelled', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Recreate' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockOnRecreate).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Recreate plex?' })).toBeNull();
  });

  it('renders port chips after the image, deduped and dimmed for unpublished ports', () => {
    const containersWithPorts: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: [
          { containerPort: 80, protocol: 'tcp', hostIp: '0.0.0.0', hostPort: 8080 },
          { containerPort: 80, protocol: 'tcp', hostIp: '::', hostPort: 8080 },
          { containerPort: 9000, protocol: 'tcp', hostIp: null, hostPort: null },
        ],
        mounts: [],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithPorts });

    const published = screen.getByText('8080->80/tcp');
    const unpublished = screen.getByText('9000/tcp');
    expect(published.className).not.toContain('muted-foreground');
    expect(unpublished.className).toContain('muted-foreground');
  });

  it('renders a mounts icon whose tooltip lists source -> destination, with [ro] for read-only mounts', () => {
    const containersWithMounts: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: [],
        mounts: [
          { type: 'bind', source: '/home/user/media', destination: '/media', rw: true },
          { type: 'bind', source: '/home/user/config', destination: '/config', rw: false },
        ],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithMounts });

    expect(screen.getByText('/home/user/media -> /media')).not.toBeNull();
    expect(screen.getByText('/home/user/config -> /config [ro]')).not.toBeNull();
    expect(screen.getByLabelText('2 mounts')).not.toBeNull();
  });

  it('shows the volume name (not the raw docker path) for named-volume mounts in the tooltip', () => {
    const containersWithVolume: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: [],
        mounts: [
          { type: 'volume', source: '/var/lib/docker/volumes/plex-config/_data', destination: '/config', rw: true },
        ],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithVolume });

    expect(screen.getByText('plex-config -> /config')).not.toBeNull();
  });

  it('pluralizes the mounts aria-label for a single mount', () => {
    const containersWithOneMount: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: [],
        mounts: [{ type: 'bind', source: '/home/user/media', destination: '/media', rw: true }],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithOneMount });

    expect(screen.getByLabelText('1 mount')).not.toBeNull();
  });

  it('makes the mounts tooltip trigger keyboard-focusable', () => {
    const containersWithMounts: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: [],
        mounts: [{ type: 'bind', source: '/home/user/media', destination: '/media', rw: true }],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithMounts });

    expect(screen.getByLabelText('1 mount').tabIndex).toBe(0);
  });

  it('caps visible port chips and rolls the rest into a "+n" overflow chip', () => {
    const manyPorts = [80, 81, 82, 83, 84, 85].map((p) => ({
      containerPort: p,
      protocol: 'tcp',
      hostIp: '0.0.0.0',
      hostPort: p,
    }));
    const containersWithManyPorts: StackContainer[] = [
      {
        id: 'abc123',
        name: 'plex-web-1',
        status: 'running',
        image: 'plexinc/pms-docker',
        service: 'web',
        ports: manyPorts,
        mounts: [],
      },
    ];
    renderPanel({ ...defaultProps, containers: containersWithManyPorts });

    expect(screen.getByText('80->80/tcp')).not.toBeNull();
    expect(screen.getByText('83->83/tcp')).not.toBeNull();

    const overflowTrigger = screen.getByLabelText('2 more ports');
    expect(overflowTrigger.textContent).toBe('+2');
    expect(overflowTrigger.tabIndex).toBe(0);

    // Overflow entries only appear inside the "+n" tooltip, not as their own top-level chips.
    expect(screen.getByText('84->84/tcp')).not.toBeNull();
    expect(screen.getByText('85->85/tcp')).not.toBeNull();
  });

  it('renders nothing extra when a container has no ports and no mounts', () => {
    renderPanel();
    expect(screen.queryByLabelText(/mounts/i)).toBeNull();
  });

  it('renders an image versions button per container and highlights update-available ones', async () => {
    mockGetImageUpdateInfo.mockImplementation(async () => [
      {
        image: 'plexinc/pms-docker',
        currentTag: null,
        latestMatchingTag: null,
        latestOverallTag: null,
        updateAvailable: null,
        sourceRepo: null,
        error: null,
      },
      {
        image: 'postgres:16',
        currentTag: '16',
        latestMatchingTag: '16.9.0',
        latestOverallTag: '18.1.0',
        updateAvailable: true,
        sourceRepo: null,
        error: null,
      },
    ]);
    renderPanel();

    const plexBtn = await screen.findByRole('button', { name: 'Image versions' });
    expect(plexBtn.className).not.toContain('text-success');

    const pgBtn = screen.getByRole('button', { name: 'Update available: 16.9.0' });
    expect(pgBtn.className).toContain('text-success');
  });

  it('labels the button Update check failed when the summary carries an error', async () => {
    mockGetImageUpdateInfo.mockImplementation(async () => [
      {
        image: 'plexinc/pms-docker',
        currentTag: null,
        latestMatchingTag: null,
        latestOverallTag: null,
        updateAvailable: null,
        sourceRepo: null,
        error: 'registry unreachable',
      },
    ]);
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Update check failed' })).toBeDefined();
  });

  it('opens the image update dialog for the clicked container', async () => {
    mockGetImageUpdateInfo.mockImplementation(async () => [
      {
        image: 'postgres:16',
        currentTag: '16',
        latestMatchingTag: '16.9.0',
        latestOverallTag: '18.1.0',
        updateAvailable: true,
        sourceRepo: null,
        error: null,
      },
    ]);
    mockGetImageChangelog.mockImplementation(async () => ({
      image: 'postgres:16',
      sourceRepo: null,
      releases: [
        {
          tagName: '16.9.0',
          name: null,
          publishedAt: null,
          url: null,
          body: '### Notes',
          prerelease: false,
        },
      ],
      error: null,
    }));
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Update available: 16.9.0' }));

    const dialog = await screen.findByText('Notes');
    expect(dialog.tagName).toBe('H3');
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined();
  });

  it('does not highlight the update button when the check failed', async () => {
    mockGetImageUpdateInfo.mockImplementation(async () => [
      {
        image: 'plexinc/pms-docker',
        currentTag: null,
        latestMatchingTag: null,
        latestOverallTag: null,
        updateAvailable: null,
        sourceRepo: null,
        error: 'registry unreachable',
      },
    ]);
    renderPanel();
    const btn = await screen.findByRole('button', { name: 'Update check failed' });
    expect(btn.className).not.toContain('text-success');
  });

  it('renders the Check for updates button next to Recreate', () => {
    renderPanel();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDefined();
  });

  it('shows a viewer Check for updates and the dialog Re-check disabled with the role reason, and nothing runs the check', async () => {
    seedSession('viewer');
    renderPanel();
    const check = screen.getByRole('button', { name: 'Check for updates' });
    expect(check.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(check.getAttribute('aria-describedby') ?? '')?.textContent).toBe(VIEWER_DENIED_COPY);
    fireEvent.click(check);

    // Opening the dialog is an awaited render, so a check the click above started would have run by now.
    fireEvent.click(screen.getAllByRole('button', { name: 'Image versions' })[0]);
    const recheck = await screen.findByRole('button', { name: 'Re-check' });
    expect(mockCheckImageUpdates).not.toHaveBeenCalled();
    expect(recheck.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(recheck);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Re-check' })).toBeNull());
    expect(mockCheckImageUpdates).not.toHaveBeenCalled();
  });

  it('lets an operator run Check for updates and the dialog Re-check', async () => {
    seedSession('operator');
    renderPanel();
    const check = screen.getByRole('button', { name: 'Check for updates' });
    expect(check.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(check);
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getAllByRole('button', { name: 'Image versions' })[0]);
    const recheck = await screen.findByRole('button', { name: 'Re-check' });
    expect(recheck.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(recheck);
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(2));
  });

  it('disables the Check for updates button when the stack has no containers', () => {
    renderPanel({ ...defaultProps, containers: [] });
    expect(screen.getByRole('button', { name: 'Check for updates' })).toHaveProperty('disabled', true);
  });

  it('calls checkImageUpdates for the stack and reports an all-clear toast', async () => {
    mockCheckImageUpdates.mockImplementation(async () => ({
      summaries: [],
      checked: 2,
      changed: 0,
      failed: 0,
    }));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));
    const firstCall = (mockCheckImageUpdates.mock.calls as unknown as { data: Record<string, unknown> }[][])[0][0];
    expect(firstCall.data.stack).toBe('plex');
    expect(firstCall.data.host).toBe('server1');
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Checked 2 images. All are up to date.'));
  });

  it('reports singular grammar for a one-image all-clear', async () => {
    mockCheckImageUpdates.mockImplementation(async () => ({
      summaries: [],
      checked: 1,
      changed: 0,
      failed: 0,
    }));
    renderPanel({ ...defaultProps, containers: [mockContainers[0]] });
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Checked 1 image. It is up to date.'));
  });

  it('shows a warning toast when some images fail the check and keeps last known state', async () => {
    mockCheckImageUpdates.mockImplementation(async () => ({
      summaries: [],
      checked: 2,
      changed: 0,
      failed: 1,
    }));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mockToastWarning).toHaveBeenCalledTimes(1));
    const message = mockToastWarning.mock.calls[0][0];
    expect(message).toContain('Checked 2 images. 1 failed');
    expect(message).toContain('keeps its last known state');
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('reports plural failure grammar for multiple failed images', async () => {
    mockCheckImageUpdates.mockImplementation(async () => ({
      summaries: [],
      checked: 3,
      changed: 0,
      failed: 2,
    }));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mockToastWarning).toHaveBeenCalledTimes(1));
    const message = mockToastWarning.mock.calls[0][0];
    expect(message).toContain('Checked 3 images. 2 failed');
    expect(message).toContain('keep their last known state');
  });

  describe('when a check changed some results', () => {
    async function checkWithChanges(offered: Record<string, boolean>, failed = 0) {
      const images = Object.keys(offered);
      mockCheckImageUpdates.mockImplementation(() => Promise.resolve({
        summaries: images.map((image) => ({
          image, currentTag: '1', latestMatchingTag: null, latestOverallTag: null, updateAvailable: offered[image], sourceRepo: null, error: null,
        })),
        checked: images.length,
        changed: images.length,
        failed,
        changedImages: images,
      }));
      renderPanel();
      const readsBefore = mockGetImageUpdateInfo.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
      await waitFor(() => expect(mockCheckImageUpdates).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mockGetImageUpdateInfo.mock.calls.length).toBeGreaterThan(readsBefore));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Check for updates' })).toHaveProperty('disabled', false));
    }

    it('says nothing when every change is an update that was found', async () => {
      await checkWithChanges({ 'app:1': true, 'db:1': true });
      expect(mockToastSuccess).not.toHaveBeenCalled();
      expect(mockToastWarning).not.toHaveBeenCalled();
    });

    it('counts only the images that no longer have an update when others got one', async () => {
      await checkWithChanges({ 'app:1': true, 'db:1': false });
      expect(mockToastSuccess.mock.calls).toEqual([['Update availability changed for 1 image.']]);
    });

    it('reports updates that are no longer offered', async () => {
      await checkWithChanges({ 'app:1': false, 'db:1': false });
      expect(mockToastSuccess.mock.calls).toEqual([['Update availability changed for 2 images.']]);
    });

    it('still reports a failure beside updates that were found', async () => {
      await checkWithChanges({ 'app:1': true }, 1);
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
      expect(mockToastSuccess).not.toHaveBeenCalled();
    });
  });

  it('shows an error toast when the check request fails', async () => {
    mockCheckImageUpdates.mockRejectedValueOnce(new Error('network down'));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    const message = mockToastError.mock.calls[0][0];
    expect(message).toContain('Failed to check for updates');
    expect(message).toContain('network down');
  });

  it('disables the Check for updates button while a check is pending', async () => {
    let resolveCheck!: () => void;
    mockCheckImageUpdates.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveCheck = () => resolve({ summaries: [], checked: 2, changed: 0, failed: 0 });
      }),
    );
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Check for updates' })).toHaveProperty('disabled', true);
    });
    resolveCheck();
  });
});
