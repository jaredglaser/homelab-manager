import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { roleReasonOf, seedSession } from '@/lib/test/session';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import type { StackContainer } from '@/types/stacks';
import type { ImageChangelog, ImageUpdateSummary } from '@/types/image-updates';
import { mockModule } from '@/lib/test/mock-module';
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth';

mock.module('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: el }: { render: ReactElement }) => el,
  TooltipContent: ({ children }: { children: ReactNode }) => <div data-slot="tooltip-content">{children}</div>,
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
  ): Promise<{ summaries: ImageUpdateSummary[]; checked: number; failed: number }> => ({
    summaries: [],
    checked: 0,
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
  { id: 'abc123', name: 'plex-web-1', status: 'running', image: 'plexinc/pms-docker', imageDigest: null, service: 'web', ports: [], mounts: [] },
  { id: 'def456', name: 'plex-db-1', status: 'exited', image: 'postgres:16', imageDigest: null, service: 'db', ports: [], mounts: [] },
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

  it('writes the state beside a container name unless it runs, and names the dot for a screen reader only then', () => {
    const states = ['running', 'exited', 'paused', 'restarting'];
    renderPanel({ ...defaultProps, containers: states.map((status) => ({ ...mockContainers[0], id: status, name: `is-${status}`, status })) });

    const words = states.map((status) => screen.getByText(`is-${status}`).parentElement?.textContent);
    expect(words).toEqual(['is-running', 'is-exitedexited', 'is-pausedpaused', 'is-restartingrestarting']);
    expect(screen.queryByText('running', { ignore: '[data-slot="tooltip-content"]' })).toBeNull();
    expect(screen.getAllByRole('img').map((dot) => dot.getAttribute('aria-label'))).toEqual(['status: running']);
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
      { id: 'xyz789', name: 'orphan-1', status: 'running', image: 'alpine', imageDigest: null, service: null, ports: [], mounts: [] },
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
    expect(within(screen.getByRole('alertdialog')).getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', 'Recreate now']);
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
        imageDigest: null,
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
        imageDigest: null,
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
        imageDigest: null,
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
        imageDigest: null,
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
        imageDigest: null,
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
        imageDigest: null,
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

  it('shows an update that was found while the page was closed, when it opens again within a minute', async () => {
    const summary: ImageUpdateSummary = {
      image: 'postgres:16', currentTag: '16', latestMatchingTag: null, latestOverallTag: null, updateAvailable: false, sourceRepo: null, error: null,
    };
    const wrapper = createWrapper();
    mockGetImageUpdateInfo.mockResolvedValue([summary]);
    const first = render(<StackContainersPanel {...defaultProps} />, { wrapper });
    await waitFor(() => expect(mockGetImageUpdateInfo).toHaveBeenCalledTimes(1));
    first.unmount();

    mockGetImageUpdateInfo.mockResolvedValue([{ ...summary, updateAvailable: true }]);
    render(<StackContainersPanel {...defaultProps} />, { wrapper });

    expect(await screen.findByRole('button', { name: 'Update available' })).toBeDefined();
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

  const CHECKED = { currentTag: '1', latestMatchingTag: null, latestOverallTag: null, sourceRepo: null, error: null };
  const upToDate: ImageUpdateSummary = { ...CHECKED, image: 'app:1', updateAvailable: false };
  const outdated: ImageUpdateSummary = { ...CHECKED, image: 'app:1', updateAvailable: true };
  const behind: ImageUpdateSummary = { ...CHECKED, image: 'app:1', latestOverallTag: '2.0.1', updateAvailable: false };
  const failure: ImageUpdateSummary = { ...CHECKED, image: 'app:1', updateAvailable: null, error: 'Docker Hub returned 404' };
  const skipped: ImageUpdateSummary = { ...CHECKED, image: 'homemade:1', updateAvailable: null, notFromRegistry: true };

  it.each<{ summaries: ImageUpdateSummary[]; message: string }>([
    { summaries: [upToDate, upToDate], message: 'Checked 2 images. No updates found.' },
    { summaries: [outdated], message: 'Checked 1 image. Update available for 1.' },
    { summaries: [upToDate, upToDate, skipped], message: 'Checked 2 images. No updates found. Skipped 1 that did not come from a registry.' },
    { summaries: [upToDate, outdated, skipped], message: 'Checked 2 images. Update available for 1. Skipped 1 that did not come from a registry.' },
    { summaries: [upToDate, skipped, skipped], message: 'Checked 1 image. No updates found. Skipped 2 that did not come from a registry.' },
    { summaries: [upToDate, behind, upToDate], message: 'Checked 3 images. No updates for their tags, but a newer version exists for 1.' },
    { summaries: [behind], message: 'Checked 1 image. No update for its tag, but a newer version exists.' },
    { summaries: [{ ...outdated, latestOverallTag: '2.0.1' }, behind, upToDate], message: 'Checked 3 images. Update available for 1. A newer version exists for 1 more.' },
    { summaries: [behind, upToDate, skipped], message: 'Checked 2 images. No updates for their tags, but a newer version exists for 1. Skipped 1 that did not come from a registry.' },
    { summaries: [behind, failure], message: 'Checked 1 image. 1 could not be checked.' },
    { summaries: [skipped, skipped], message: 'Nothing to check. This stack has no images from a registry.' },
    { summaries: [upToDate, outdated, failure], message: 'Checked 2 images. 1 could not be checked.' },
    { summaries: [upToDate, failure, failure, skipped], message: 'Checked 1 image. 2 could not be checked. Skipped 1 that did not come from a registry.' },
  ])('says "$message" after a check, matching the update icons', async ({ summaries: checks, message }) => {
    const summaries = checks.map((summary, i) => ({ ...summary, image: `app-${i}:1` }));
    const failed = summaries.filter((summary) => summary.error !== null).length;
    const checked = summaries.filter((summary) => summary.error === null && !summary.notFromRegistry).length;
    mockGetImageUpdateInfo.mockResolvedValue(summaries);
    mockCheckImageUpdates.mockResolvedValue({ summaries, checked, failed });
    renderPanel({ ...defaultProps, host: 'nas01', containers: summaries.map(({ image }, i) => ({ ...mockContainers[0], id: `c${i}`, image })) });

    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));

    const [shown, other] = failed > 0 ? [mockToastWarning, mockToastSuccess] : [mockToastSuccess, mockToastWarning];
    await waitFor(() => expect(shown.mock.calls).toEqual([[message]]));
    expect(other).not.toHaveBeenCalled();
    expect(mockCheckImageUpdates.mock.calls).toEqual([[{ data: { stack: 'plex', host: 'nas01' } }]]);
    const green = summaries.filter((summary) => summary.updateAvailable === true).length;
    expect(screen.queryAllByRole('button', { name: 'Update available' })).toHaveLength(green);
    const named = screen.queryAllByRole('button', { name: 'Newer version: 2.0.1' });
    expect(named).toHaveLength(checks.filter((summary) => summary === behind).length);
    expect(named.some((button) => button.classList.contains('text-success'))).toBe(false);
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
        resolveCheck = () => resolve({ summaries: [], checked: 2, failed: 0 });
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
