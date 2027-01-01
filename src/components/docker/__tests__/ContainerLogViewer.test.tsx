import { describe, it, expect, mock, afterAll, afterEach, spyOn } from 'bun:test';
import { render, screen, waitFor } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';
import type { LogStreamState } from '@/lib/docker/log-stream-registry';

let setupFailure: Error | null = null;

// Track mock terminal instances for lifecycle testing
const mockTerminalInstances: { dispose: ReturnType<typeof mock>; loadAddon: ReturnType<typeof mock>; open: ReturnType<typeof mock>; resize: ReturnType<typeof mock> }[] = [];

// Mock xterm.js - CJS modules need default export for bun:test ESM loader
mock.module('@xterm/xterm', () => ({
  default: {
    Terminal: class MockTerminal {
      disableStdin = true;
      loadAddon = mock(() => {});
      open = mock(() => {});
      dispose = mock(() => {});
      writeln = mock(() => {});
      write = mock(() => {});
      resize = mock(() => {});
      onLineFeed = mock(() => ({ dispose: mock(() => {}) }));
      onWriteParsed = mock(() => ({ dispose: mock(() => {}) }));
      cols = 80;
      rows = 24;
      buffer = { active: { length: 0, getLine: () => null, viewportY: 0, baseY: 0, cursorY: 0 } };
      constructor() {
        if (setupFailure) throw setupFailure;
        mockTerminalInstances.push(this as unknown as typeof mockTerminalInstances[0]);
      }
    },
  },
}));

// Track fit calls
const mockFitFn = mock(() => {});
const mockProposeDimensions = mock(() => ({ cols: 80, rows: 24 }));

mock.module('@xterm/addon-fit', () => ({
  default: {
    FitAddon: class MockFitAddon {
      fit = mockFitFn;
      proposeDimensions = mockProposeDimensions;
      dispose = mock(() => {});
      activate = mock(() => {});
    },
  },
}));

// Mock xterm.js CSS import
mock.module('@xterm/xterm/css/xterm.css', () => ({}));

// Mock useContainerLogs
let mockReturnValue: LogStreamState = { connected: false, message: null };

mockModule<typeof import('@/hooks/useContainerLogs')>('@/hooks/useContainerLogs', (real) => ({ ...real, 
  useContainerLogs: (opts: { containerId: string; host: string }) => {
    lastCallOpts = opts;
    return mockReturnValue;
  },
}));

let lastCallOpts: { containerId: string; host: string } | null = null;

// Spy the shared viewer counter so we can assert the component registers on mount and disposes on unmount.
const mockDisposeViewer = mock(() => {});
const mockRegisterViewer = mock(() => mockDisposeViewer);
mockModule<typeof import('@/lib/docker/log-viewer-count')>('@/lib/docker/log-viewer-count', (real) => ({
  ...real,
  logViewerTracker: { register: mockRegisterViewer, count: () => 0 },
}));

// Mock ResizeObserver
let lastResizeCallback: (() => void) | null = null;
const mockObserve = mock(() => {});
const mockDisconnect = mock(() => {});

class MockResizeObserver {
  constructor(callback: () => void) {
    lastResizeCallback = callback;
  }
  observe = mockObserve;
  disconnect = mockDisconnect;
  unobserve = mock(() => {});
}

const originalResizeObserver = (globalThis as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver;
(globalThis as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver = MockResizeObserver;

afterAll(() => {
  (globalThis as unknown as { ResizeObserver: typeof MockResizeObserver }).ResizeObserver = originalResizeObserver;
});

const { default: ContainerLogViewer } = await import('../ContainerLogViewer');

describe('ContainerLogViewer', () => {
  it('shows skeleton loading state when not ready', () => {
    mockReturnValue = { connected: false, message: null };
    const { container } = render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);
    // Skeleton elements should be present
    expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
    // Terminal container should be invisible (opacity-0)
    const termContainer = container.querySelector('.transition-opacity');
    expect(termContainer?.className).toContain('opacity-0');
  });

  it('hides skeleton when connected with terminal', async () => {
    mockReturnValue = { connected: true, message: null };
    mockTerminalInstances.length = 0;
    const { container } = render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);

    // Wait for terminal to initialize (triggers ready state)
    await waitFor(() => {
      expect(mockTerminalInstances.length).toBeGreaterThan(0);
    });

    // Once ready, skeleton should be gone and terminal visible
    await waitFor(() => {
      expect(container.querySelectorAll('[data-slot="skeleton"]').length).toBe(0);
      const termContainer = container.querySelector('.transition-opacity');
      expect(termContainer?.className).toContain('opacity-100');
    });
  });

  it('shows the message instead of the skeleton, in a row after the log and not inside it', () => {
    mockReturnValue = { connected: false, message: 'Connection refused' };
    const { container } = render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);
    const strip = screen.getByRole('alert');
    expect(strip.textContent).toBe('Connection refused');
    expect(strip.previousElementSibling?.contains(container.querySelector('.xterm-own-scrollbar-hidden'))).toBe(true);
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0);
  });

  it('shows in the same row that the terminal could not start', async () => {
    mockReturnValue = { connected: false, message: null };
    setupFailure = new Error('No terminal');
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);
      expect((await screen.findByRole('alert')).textContent).toBe('No terminal');
    } finally {
      setupFailure = null;
      errorSpy.mockRestore();
    }
  });

  describe('when a message comes or goes', () => {
    async function renderReady() {
      mockReturnValue = { connected: true, message: null };
      mockTerminalInstances.length = 0;
      const view = <ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />;
      const { rerender, container } = render(view);
      await waitFor(() => { expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0); });
      const terminal = mockTerminalInstances.at(-1)!;
      return {
        terminal,
        show: (message: string | null) => {
          mockReturnValue = { connected: true, message };
          rerender(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} paused={message !== null} />);
        },
      };
    }

    afterEach(() => { mockProposeDimensions.mockImplementation(() => ({ cols: 80, rows: 24 })); });

    it.each([['Connection lost', 22], [null, 24]])('fits the terminal in the same render (%p)', async (message, rows) => {
      const { terminal, show } = await renderReady();
      show(message === null ? 'Connection lost' : null);
      terminal.resize.mockClear();
      mockProposeDimensions.mockImplementation(() => ({ cols: 80, rows }));

      show(message);

      expect(terminal.resize).toHaveBeenLastCalledWith(expect.any(Number), rows);
    });

    it('still shows the message when the fit fails', async () => {
      const { show } = await renderReady();
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      try {
        mockProposeDimensions.mockImplementation(() => { throw new Error('renderer is gone'); });
        show('Connection lost');
        show(null);
        show('Connection lost');

        expect(screen.getByRole('alert').textContent).toBe('Connection lost');
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it('shows no row without a message', () => {
    mockReturnValue = { connected: true, message: null };
    render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('passes correct props to useContainerLogs', () => {
    mockReturnValue = { connected: true, message: null };
    lastCallOpts = null;
    render(<ContainerLogViewer containerId="my-container" host="my-host" wordWrap={false} />);
    expect(lastCallOpts).not.toBeNull();
    expect(lastCallOpts!.containerId).toBe('my-container');
    expect(lastCallOpts!.host).toBe('my-host');
  });

  it('initializes terminal and calls dispose on unmount', async () => {
    mockReturnValue = { connected: true, message: null };
    mockTerminalInstances.length = 0;

    const { unmount } = render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);

    // Wait for async terminal initialization
    await waitFor(() => {
      expect(mockTerminalInstances.length).toBeGreaterThan(0);
    });

    const term = mockTerminalInstances[mockTerminalInstances.length - 1];
    expect(term.open).toHaveBeenCalled();

    // Unmount should dispose the terminal
    unmount();
    expect(term.dispose).toHaveBeenCalled();
  });

  it('sets up ResizeObserver after terminal init', async () => {
    mockReturnValue = { connected: true, message: null };
    mockTerminalInstances.length = 0;
    mockObserve.mockClear();
    mockFitFn.mockClear();
    lastResizeCallback = null;

    render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);

    // Wait for async terminal initialization which triggers re-render
    await waitFor(() => {
      expect(mockTerminalInstances.length).toBeGreaterThan(0);
    });

    // ResizeObserver should be set up after terminal state update
    await waitFor(() => {
      expect(mockObserve).toHaveBeenCalled();
    });

    // Simulate a resize event - should call fit without error
    const cb = lastResizeCallback as (() => void) | null;
    if (cb) {
      cb();
    }
  });

  it('registers with the shared viewer tracker on mount and disposes on unmount', () => {
    mockReturnValue = { connected: true, message: null };
    mockRegisterViewer.mockClear();
    mockDisposeViewer.mockClear();
    const { unmount } = render(<ContainerLogViewer containerId="abc123" host="server" wordWrap={false} />);
    expect(mockRegisterViewer).toHaveBeenCalledTimes(1);
    unmount();
    expect(mockDisposeViewer).toHaveBeenCalledTimes(1);
  });
});
