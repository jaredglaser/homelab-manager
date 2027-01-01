import { describe, it, expect, jest, mock, beforeEach } from 'bun:test';
import { muxConnection } from '@/lib/mux/mux-connection';
import { seedSession } from '@/lib/test/session';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';
import type { DockerStatsRow } from '@/types/docker';
import { mockModule } from '@/lib/test/mock-module';

mockModule<typeof import('@/hooks/toastAtom')>('@/hooks/toastAtom', (real) => ({ ...real, 
  useToast: () => ({ showToast: () => {} }),
}));

mockModule<typeof import('@/hooks/usePulseIndicator')>('@/hooks/usePulseIndicator', (real) => ({ ...real, 
  usePulseIndicator: () => ({
    indicatorRef: { current: null },
    pingRef: { current: null },
    dotRef: { current: null },
  }),
}));

/** Records every buildContainerChartData call so tests can assert reuse vs rebuild */
const chartDataCalls: DockerStatsRow[][] = [];
mockModule<typeof import('@/hooks/useContainerChartData')>('@/hooks/useContainerChartData', (real) => ({ ...real, 
  buildContainerChartData: (chartData: DockerStatsRow[]) => {
    chartDataCalls.push(chartData);
    return { sparklineData: undefined, dataPoints: [] };
  },
}));

// xterm is pulled in by ContainerDetailPanel → ContainerLogViewer
mock.module('@xterm/xterm', () => ({
  default: {
    Terminal: class {
      loadAddon = () => {};
      open = () => {};
      dispose = () => {};
      writeln = () => {};
      write = () => {};
    },
  },
}));
mock.module('@xterm/addon-fit', () => ({
  default: {
    FitAddon: class {
      fit = () => {};
      dispose = () => {};
      activate = () => {};
    },
  },
}));
mock.module('@xterm/xterm/css/xterm.css', () => ({}));

mockModule<typeof import('@/hooks/useContainerLogs')>('@/hooks/useContainerLogs', (real) => ({ ...real, 
  useContainerLogs: () => ({ isConnected: false, error: null }),
}));

// Stub the chart renderer so echarts never loads
mock.module('@/components/docker/DualSeriesChartRenderer', () => ({
  default: () => <div data-testid="echarts-mock" />,
}));
mockModule<typeof import('@/hooks/useEChartSlide')>('@/hooks/useEChartSlide', (real) => ({ ...real, 
  useEChartSlide: () => () => {},
}));

mock.module('@/components/docker/ContainerActionButtons', () => ({
  default: () => null,
}));

mockModule<typeof import('@/lib/utils/icon-resolver')>('@/lib/utils/icon-resolver', (real) => ({ ...real, 
  getIconUrl: (slug: string | null) => (slug ? `/${slug}.png` : '/icon.png'),
  FALLBACK_ICON_URL: '/fallback.png',
  AVAILABLE_ICONS: [],
  extractImageBaseName: (image: string) => image,
  hasIcon: () => false,
  findIconContaining: () => null,
}));

const { default: ContainerTable } = await import('../ContainerTable');
const { createStore, Provider } = await import('jotai');

type TableProps = React.ComponentProps<typeof ContainerTable>;

function renderTable(overrides: Partial<TableProps> = {}) {
  const store = createStore();
  return render(
    <Provider store={store}>
      <ContainerTable {...defaultProps} {...overrides} />
    </Provider>,
  );
}

const baseDate = new Date('2024-01-01T00:00:00Z');

function makeInventory(
  host: string,
  containerId: string,
  name: string,
  state: DockerInventorySnapshotContainer['state'] = 'running',
): DockerInventorySnapshotContainer {
  return {
    host,
    containerId,
    name,
    image: 'nginx:latest',
    imageDigest: null,
    state,
    composeProject: null,
    serviceKey: name,
    startedAt: baseDate,
    finishedAt: null,
    exitCode: null,
    labels: {},
    ports: [],
    mounts: [],
    updatedAt: baseDate,
  };
}

function makeStatsRow(host: string, containerId: string, time: number): DockerStatsRow {
  return {
    time,
    host,
    container_id: containerId,
    container_name: 'nginx',
    image: 'nginx:latest',
    cpu_percent: 5,
    memory_usage: 100,
    memory_limit: 1000,
    memory_percent: 10,
    network_rx_bytes_per_sec: 0,
    network_tx_bytes_per_sec: 0,
    block_io_read_bytes_per_sec: 0,
    block_io_write_bytes_per_sec: 0,
  };
}

const defaultProps = {
  search: '',
  scrollToHost: null,
  onScrolledToHost: () => {},
  inventory: new Map<string, DockerInventorySnapshotContainer>(),
  isInventoryConnected: true,
  inventoryError: null,
  latestByEntity: new Map<string, DockerStatsRow>(),
  rows: [] as DockerStatsRow[],
  hasData: true,
  isConnected: true,
  error: null,
  isStale: false,
  staleEntities: new Set<string>(),
  entityIcons: {} as Record<string, { iconSlug: string | null; serviceKeyEntity: string }>,
  onIconChange: async () => {},
};

beforeEach(() => {
  seedSession('admin');
});

describe('ContainerTable', () => {
  it('renders error state when error and no data', () => {
    renderTable({ error: new Error('Connection refused'), hasData: false });
    expect(screen.getByText(/Connection refused/)).toBeDefined();
  });

  it('renders inventory error when inventoryError set and inventory empty', () => {
    renderTable({ inventoryError: new Error('Inventory stream failed'), inventory: new Map() });
    expect(screen.getByText(/Inventory stream failed/)).toBeDefined();
  });

  it('leaves a lost connection to the line at the top of the page', () => {
    renderTable({ error: new Error('Connection refused'), hasData: false, isConnected: false });
    expect(screen.queryByText(/Connection refused/)).toBeNull();
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it('shows no inventory error while the connection is down', () => {
    renderTable({ inventoryError: new Error('Inventory stream failed'), inventory: new Map(), isInventoryConnected: false });
    expect(screen.queryByText(/Inventory stream failed/)).toBeNull();
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it.each([
    ['running', 1],
    ['exited', 0],
  ] as const)('with only a %s container, shows %d warnings that no new data arrives', (state, count) => {
    jest.useFakeTimers();
    try {
      muxConnection.live.setLive();
      renderTable({ isStale: true, inventory: new Map([['host1/c1', makeInventory('host1', 'c1', 'app', state)]]) });
      act(() => { jest.advanceTimersByTime(10_000); });
      expect(screen.queryAllByText(/No new data is arriving/)).toHaveLength(count);
    } finally {
      act(() => { muxConnection.live.reset(); });
      jest.useRealTimers();
    }
  });

  it('renders spinner when not connected and no data', () => {
    renderTable({ isConnected: false, hasData: false });
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it('renders without crashing with empty inventory', () => {
    const { container } = renderTable();
    expect(container).toBeDefined();
  });

  it('renders host name for each host in inventory', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'nginx')],
      ['host2/c2', makeInventory('host2', 'c2', 'redis')],
    ]);
    renderTable({ inventory });
    expect(screen.getByText('host1')).toBeDefined();
    expect(screen.getByText('host2')).toBeDefined();
  });

  it('renders container names from inventory including stopped containers', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'running-app', 'running')],
      ['host1/c2', makeInventory('host1', 'c2', 'stopped-app', 'exited')],
    ]);
    renderTable({ inventory });
    expect(screen.getByText('running-app')).toBeDefined();
    expect(screen.getByText('stopped-app')).toBeDefined();
  });

  it('shows state chip for non-running container', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'old-app', 'exited')],
    ]);
    renderTable({ inventory });
    const chips = screen.getAllByTestId('container-state-chip');
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].getAttribute('data-state')).toBe('exited');
  });

  it('does not render state chip for running container (uses pulse indicator instead)', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'live-app', 'running')],
    ]);
    renderTable({ inventory });
    const chips = screen.queryAllByTestId('container-state-chip');
    expect(chips.length).toBe(0);
  });

  it('shows spinner when stats connected but inventory not yet connected and empty', () => {
    renderTable({ isConnected: true, hasData: true, isInventoryConnected: false, inventory: new Map() });
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it('renders table when stats connected and inventory connected (even if empty)', () => {
    renderTable({ isConnected: true, hasData: true, isInventoryConnected: true, inventory: new Map() });
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    expect(screen.getByText('No data')).toBeDefined();
  });

  it('renders restarting container with the state chip alone', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'crashing-app', 'restarting')],
    ]);
    renderTable({ inventory });
    const chips = screen.getAllByTestId('container-state-chip');
    expect(chips.length).toBeGreaterThan(0);
    expect(chips[0].getAttribute('data-state')).toBe('restarting');
    expect(document.querySelector('[title="No data yet"], [title^="Last updated"]')).toBeNull();
  });

  it('running-but-stale row receives stale variant', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'stale-app', 'running')],
    ]);
    const { container } = renderTable({ inventory, latestByEntity: new Map() });
    const staleRows = container.querySelectorAll('[data-row-variant="stale"]');
    expect(staleRows.length).toBeGreaterThan(0);
  });

  it('shows a host that stopped reporting as old while its last rows are still in the window', () => {
    const row = (host: string) => makeStatsRow(host, 'c1', Date.now());
    const { container } = renderTable({
      inventory: new Map([
        ['host1/c1', makeInventory('host1', 'c1', 'quiet-app')],
        ['host2/c1', makeInventory('host2', 'c1', 'live-app')],
      ]),
      latestByEntity: new Map([['host1/c1', row('host1')], ['host2/c1', row('host2')]]),
      rows: [row('host1'), row('host2')],
      staleEntities: new Set(['host1/c1']),
    });
    const variant = (host: string) => container.querySelector(`[data-host-id="${host}"]`)?.getAttribute('data-row-variant');
    expect(variant('host1')).toBe('stale');
    expect(variant('host2')).toBe('host');
  });

  it('keeps the icon the user picked and turns the dot late on a container that stopped reporting', () => {
    const row = makeStatsRow('host1', 'c1', Date.now());
    const { container } = renderTable({
      inventory: new Map([['host1/c1', makeInventory('host1', 'c1', 'quiet-app')]]),
      latestByEntity: new Map([['host1/c1', row]]),
      rows: [row],
      staleEntities: new Set(['host1/c1']),
      entityIcons: { 'host1/c1': { iconSlug: 'picked', serviceKeyEntity: 'host1/quiet-app' } },
    });
    expect(container.querySelector('img[src="/picked.png"]')).not.toBeNull();
    const dot = container.querySelector<HTMLElement>('[title^="Last updated"]')?.lastElementChild as HTMLElement;
    expect(dot.style.backgroundColor).toBe('var(--indicator-late)');
  });

  it('stopped container row receives stopped variant', () => {
    const inventory = new Map([
      ['host1/c1', makeInventory('host1', 'c1', 'stopped-app', 'exited')],
    ]);
    const { container } = renderTable({ inventory });
    const stoppedRows = container.querySelectorAll('[data-row-variant="stopped"]');
    expect(stoppedRows.length).toBeGreaterThan(0);
  });

  it('shows exit metadata in the expanded detail panel for an exited container', () => {
    const inventory = new Map([
      ['host1/abc123', {
        ...makeInventory('host1', 'abc123', 'old-app', 'exited'),
        finishedAt: new Date('2024-01-01T01:00:00Z'),
        exitCode: 137,
      }],
    ]);

    renderTable({ inventory });

    fireEvent.click(screen.getByText('old-app'));

    expect(screen.getAllByText('stopped').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Exit')).toBeDefined();
    expect(screen.getByText('137')).toBeDefined();
  });

  describe('search', () => {
    const inventory = new Map([
      ['alpha/c1', { ...makeInventory('alpha', 'c1', 'web'), image: 'ghcr.io/acme/shop:2' }],
      ['alpha/c2', { ...makeInventory('alpha', 'c2', 'cache'), image: 'redis:7', composeProject: 'Media' }],
      ['beta/c3', { ...makeInventory('beta', 'c3', 'plex'), image: 'plexinc/pms-docker', composeProject: 'media' }],
    ]);
    const names = () => [...document.querySelectorAll('[data-row-variant]')].map((row) => /alpha|beta|web|cache|plex/.exec(row.textContent)?.[0]);

    function searchable(props: Partial<TableProps> = {}) {
      const store = createStore();
      const table = (search: string) => (
        <Provider store={store}>
          <ContainerTable {...defaultProps} inventory={inventory} {...props} search={search} />
        </Provider>
      );
      const view = render(table(''));
      return (text: string) => { view.rerender(table(text)); };
    }

    it.each([
      ['name', ' WEB ', ['alpha', 'web']],
      ['image', 'acme/shop', ['alpha', 'web']],
      ['stack', 'media', ['alpha', 'cache', 'beta', 'plex']],
    ])('keeps the containers and hosts that match by %s', (_by, text, expected) => {
      searchable()(text);
      expect(names()).toEqual(expected);
    });

    it('opens closed hosts for the search, and brings back what was open before', () => {
      const search = searchable();
      fireEvent.click(screen.getByText('alpha'));
      expect(names()).toEqual(['alpha', 'beta', 'plex']);

      search('media');
      expect(names()).toEqual(['alpha', 'cache', 'beta', 'plex']);
      fireEvent.click(screen.getByText('beta'));
      expect(names()).toEqual(['alpha', 'cache', 'beta']);

      search('');
      expect(names()).toEqual(['alpha', 'beta', 'plex']);
    });

    it('opens a host closed by hand again for the next search text', () => {
      const search = searchable();
      search('med');
      fireEvent.click(screen.getByText('beta'));
      search('media');
      expect(names()).toEqual(['alpha', 'cache', 'beta', 'plex']);
    });

    it('opens it again for the same text after another one', () => {
      const search = searchable();
      search('media');
      fireEvent.click(screen.getByText('beta'));
      search('');
      search('media');
      expect(names()).toEqual(['alpha', 'cache', 'beta', 'plex']);
    });

    it('keeps the totals of the whole host', () => {
      const row = (id: string) => ({ ...makeStatsRow('alpha', id, Date.now()), cpu_percent: 21 });
      const search = searchable({ latestByEntity: new Map([['alpha/c1', row('c1')], ['alpha/c2', row('c2')]]) });
      search('web');
      expect(document.querySelector('[data-host-id="alpha"]')?.textContent).toContain('42');
    });

    it('says that nothing matches', () => {
      searchable()('Zebra');
      expect(names()).toEqual([]);
      expect(screen.getByText('No container name, image or stack contains "Zebra".')).toBeDefined();
    });
  });

  describe('chart data memoization', () => {
    function renderWithRows(rows: DockerStatsRow[]) {
      const inventory = new Map([['host1/c1', makeInventory('host1', 'c1', 'nginx')]]);
      const latestByEntity = new Map([['host1/c1', rows[rows.length - 1]!]]);
      const store = createStore();
      const view = render(
        <Provider store={store}>
          <ContainerTable {...defaultProps} inventory={inventory} rows={rows} latestByEntity={latestByEntity} />
        </Provider>,
      );
      const rerenderWithRows = (nextRows: DockerStatsRow[]) => {
        view.rerender(
          <Provider store={store}>
            <ContainerTable {...defaultProps} inventory={inventory} rows={nextRows} latestByEntity={latestByEntity} />
          </Provider>,
        );
      };
      return { rerenderWithRows };
    }

    it('does not rebuild chart data when rows refresh with identical timestamps', () => {
      const rows = [
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:00Z')),
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:01Z')),
      ];
      const { rerenderWithRows } = renderWithRows(rows);
      const callsAfterMount = chartDataCalls.length;
      expect(callsAfterMount).toBeGreaterThan(0);

      // Simulate a periodic buffer refresh: fresh row objects, same data points.
      rerenderWithRows(rows.map((r) => ({ ...r })));

      expect(chartDataCalls.length).toBe(callsAfterMount);
    });

    it('rebuilds chart data when a new data point arrives', () => {
      const rows = [
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:00Z')),
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:01Z')),
      ];
      const { rerenderWithRows } = renderWithRows(rows);
      const callsAfterMount = chartDataCalls.length;

      rerenderWithRows([...rows, makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:02Z'))]);

      expect(chartDataCalls.length).toBeGreaterThan(callsAfterMount);
      expect(chartDataCalls[chartDataCalls.length - 1]!).toHaveLength(3);
    });

    it('rebuilds chart data when window eviction drops a leading row', () => {
      const rows = [
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:00Z')),
        makeStatsRow('host1', 'c1', Date.parse('2024-01-01T00:00:01Z')),
      ];
      const { rerenderWithRows } = renderWithRows(rows);
      const callsAfterMount = chartDataCalls.length;

      rerenderWithRows(rows.slice(1));

      expect(chartDataCalls.length).toBeGreaterThan(callsAfterMount);
      expect(chartDataCalls[chartDataCalls.length - 1]!).toHaveLength(1);
    });
  });
});
