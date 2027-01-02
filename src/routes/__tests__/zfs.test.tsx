import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@/lib/test/testing-library';
import { QueryClientProvider } from '@tanstack/react-query';
import { Provider, createStore } from 'jotai';
import { mockModule } from '@/lib/test/mock-module';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import { seedSession } from '@/lib/test/session';
import { queryClient } from '@/lib/query-client';
import { ZFS_PRELOAD_KEY } from '@/lib/constants/preload-queries';
import { poolProblemMessage, zfsDeviceState } from '@/lib/zfs/device-state';
import { ZFS_NODE_PENDING_MESSAGE, zfsNodeNotice, type ZfsNodeSummary } from '@/lib/zfs/node-state';
import type { ZFSStatsRow } from '@/types/zfs';
import type * as EChartsLazyModule from '@/components/charts/EChartsLazy';
import type * as ZfsFunctions from '@/data/zfs/functions';

const fakeMux = new FakeMuxConnection();
mockModule<typeof import('@/lib/mux/mux-connection')>('@/lib/mux/mux-connection', (real) => ({
  ...real,
  muxConnection: fakeMux,
}));

let nodes: ZfsNodeSummary[] = [];
let nodesAnswer: Promise<ZfsNodeSummary[]> | undefined;
let history: ZFSStatsRow[] = [];
let lastSample: Promise<ZFSStatsRow[]> = Promise.resolve([]);
mockModule<typeof ZfsFunctions>('@/data/zfs/functions', (real) => ({
  ...real,
  listZfsNodes: mock(() => nodesAnswer ?? Promise.resolve(nodes)) as unknown as typeof real.listZfsNodes,
  getHistoricalZFSStats: mock(async () => history) as unknown as typeof real.getHistoricalZFSStats,
  getZfsLastSample: mock(() => lastSample) as unknown as typeof real.getZfsLastSample,
}));

mockModule<typeof EChartsLazyModule>('@/components/charts/EChartsLazy', (real) => ({ ...real, default: () => null }));

const { Route } = await import('@/routes/zfs');
const ZfsPage = Route.options.component!;

function node(overrides: Partial<ZfsNodeSummary>): ZfsNodeSummary {
  return {
    id: 1,
    name: 'pve1',
    address: '10.0.0.5',
    port: 22,
    allowedFrom: null,
    state: 'ok',
    hostKeyFingerprint: 'SHA256:abc',
    seenHostKeyFingerprint: null,
    lastSuccessAt: null,
    ...overrides,
  };
}

function poolRow(host: string): ZFSStatsRow {
  return {
    time: Date.now() - 2_000,
    host,
    pool: 'tank',
    entity: 'tank',
    entity_type: 'pool',
    indent: 0,
    capacity_alloc: 1e9,
    capacity_free: 9e9,
    read_ops_per_sec: 1,
    write_ops_per_sec: 1,
    read_bytes_per_sec: 1,
    write_bytes_per_sec: 1,
    utilization_percent: 10,
    state: 'ONLINE',
  };
}

const problemText = (host: string, state: string) => poolProblemMessage('tank', host, zfsDeviceState(state)!)!;

function renderPage() {
  return render(
    <QueryClientProvider client={queryClient}>
      <Provider store={createStore()}><ZfsPage /></Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  fakeMux.subscriptions.clear();
  fakeMux.status = { connected: true, error: null };
  queryClient.clear();
  localStorage.clear();
  lastSample = Promise.resolve([]);
  nodesAnswer = undefined;
  seedSession('viewer');
});

describe('ZFS page, node wiring', () => {
  it('shows each node notice on its host row and counts a pending node with no rows in the summary', async () => {
    nodes = [
      node({ id: 1, name: 'pve1', state: 'key_refused' }),
      node({ id: 2, name: 'pve2', state: 'pending' }),
    ];
    history = [poolRow('pve1')];
    renderPage();

    expect(await screen.findByText(zfsNodeNotice(nodes[0], () => '', 'zfs-page')!)).toBeTruthy();
    expect(await screen.findByText(ZFS_NODE_PENDING_MESSAGE)).toBeTruthy();
    expect((await screen.findByText('hosts')).parentElement?.textContent).toBe('2 hosts');
  });

  it('drops the rows of a node that was removed from the list', async () => {
    nodes = [node({ id: 1, name: 'pve1' })];
    history = [poolRow('pve1'), poolRow('gone')];
    renderPage();

    expect((await screen.findByText('hosts')).parentElement?.textContent).toBe('1 hosts');
  });
});

describe('ZFS page, bar between the table and the charts', () => {
  it('shows the charts and the bar once a node has a pool', async () => {
    nodes = [node({ id: 1, name: 'pve1' })];
    history = [poolRow('pve1')];
    renderPage();

    expect(await screen.findByRole('separator', { name: 'Resize the charts' })).toBeTruthy();
    expect(screen.getByText('Pool I/O Speed')).toBeTruthy();
  });

  it('shows neither while no node has a pool', async () => {
    nodes = [node({ id: 1, name: 'pve1', state: 'pending' })];
    history = [{ ...poolRow('pve1'), pool: '', entity: '', entity_type: 'host' }];
    renderPage();

    expect(await screen.findByText(ZFS_NODE_PENDING_MESSAGE)).toBeTruthy();
    expect(screen.queryByRole('separator', { name: 'Resize the charts' })).toBeNull();
    expect(screen.queryByText('Pool I/O Speed')).toBeNull();
  });
});

describe('ZFS page, pool states', () => {
  const shownStates = () => screen.queryAllByTestId('zfs-state-chip').map((chip) => chip.textContent);

  it('shows a viewer the state of a pool, on its host too and in a banner', async () => {
    nodes = [node({ id: 1, name: 'pve1' })];
    history = [{ ...poolRow('pve1'), state: 'DEGRADED' }];
    renderPage();

    expect(await screen.findByText(problemText('pve1', 'DEGRADED'))).toBeTruthy();
    expect(shownStates()).toEqual(['Degraded', 'Degraded']);
  });

  it('keeps the last states and the notice of a host that cannot be reached', async () => {
    nodes = [node({ id: 1, name: 'pve1', state: 'unreachable', lastSuccessAt: Date.now() - 2_000 })];
    history = [{ ...poolRow('pve1'), state: 'DEGRADED' }];
    renderPage();

    expect(await screen.findByTestId('zfs-node-notice-pve1')).toBeTruthy();
    expect(shownStates()).toEqual(['Degraded', 'Degraded']);
    expect(await screen.findByText(problemText('pve1', 'DEGRADED'))).toBeTruthy();
  });

  it('drops the setup script advice of a failed read only while a pool of that host is broken', async () => {
    const lastSuccessAt = Date.now() - 2_000;
    nodes = [
      node({ id: 1, name: 'pve1', state: 'error', lastSuccessAt }),
      node({ id: 2, name: 'pve2', state: 'error', lastSuccessAt }),
    ];
    history = [{ ...poolRow('pve1'), state: 'SUSPENDED' }, { ...poolRow('pve2'), state: 'DEGRADED' }];
    renderPage();

    const textFor = (summary: ZfsNodeSummary, hasBrokenPool: boolean) =>
      zfsNodeNotice({ ...summary, lastSuccessAt: null }, () => '', 'zfs-page', hasBrokenPool)!;
    await screen.findByText(problemText('pve1', 'SUSPENDED'));
    expect(screen.getByTestId('zfs-node-notice-pve1').textContent).toStartWith(textFor(nodes[0], true));
    expect(screen.getByTestId('zfs-node-notice-pve2').textContent).toStartWith(textFor(nodes[1], false));
  });

  it('keeps minimized notices minimized after a reload while the last data of an unreachable host loads', async () => {
    nodes = [
      node({ id: 1, name: 'pve1', state: 'unreachable', lastSuccessAt: Date.now() - 200_000 }),
      node({ id: 2, name: 'pve2' }),
    ];
    history = [{ ...poolRow('pve2'), state: 'DEGRADED' }];
    const pve1 = [{ ...poolRow('pve1'), time: nodes[0].lastSuccessAt!, state: 'FAULTED' }];
    lastSample = Promise.resolve(pve1);
    const firstVisit = renderPage();
    await screen.findByText(problemText('pve1', 'FAULTED'));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    firstVisit.unmount();

    queryClient.clear();
    const answer = Promise.withResolvers<ZFSStatsRow[]>();
    lastSample = answer.promise;
    renderPage();
    expect(await screen.findByRole('button', { name: /^Degraded\./ })).toBeTruthy();
    await act(async () => answer.resolve(pve1));
    expect(await screen.findByRole('button', { name: /^Faulted\./ })).toBeTruthy();
    expect(screen.queryByText(problemText('pve1', 'FAULTED'))).toBeNull();
    expect(screen.queryByText(problemText('pve2', 'DEGRADED'))).toBeNull();
  });

  it('keeps the notice of a host minimized while it sends nothing for longer than the page keeps rows', async () => {
    nodes = [node({ id: 1, name: 'pve1' }), node({ id: 2, name: 'pve2' })];
    const pve1 = { ...poolRow('pve1'), state: 'DEGRADED' };
    const pve2 = { ...poolRow('pve2'), state: 'DEGRADED' };
    history = [pve1, pve2];
    const firstVisit = renderPage();
    await screen.findByText(problemText('pve1', 'DEGRADED'));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    firstVisit.unmount();

    for (const sending of [[pve2], [pve1, pve2]]) {
      queryClient.clear();
      history = sending;
      const visit = renderPage();
      expect(await screen.findByRole('button', { name: /^Degraded\./ })).toBeTruthy();
      expect((await screen.findByText('hosts')).parentElement?.textContent).toBe(`${sending.length} hosts`);
      expect(screen.queryByText(problemText('pve1', 'DEGRADED'))).toBeNull();
      expect(screen.queryByText(problemText('pve2', 'DEGRADED'))).toBeNull();
      visit.unmount();
    }
  });

  it('forgets a minimized problem that was solved, also when the history is there before the list of nodes', async () => {
    nodes = [node({ id: 1, name: 'pve1' })];
    history = [{ ...poolRow('pve1'), state: 'DEGRADED' }];
    const firstVisit = renderPage();
    await screen.findByText(problemText('pve1', 'DEGRADED'));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    firstVisit.unmount();

    queryClient.clear();
    history = [poolRow('pve1')];
    queryClient.setQueryData(ZFS_PRELOAD_KEY, history);
    const answer = Promise.withResolvers<ZfsNodeSummary[]>();
    nodesAnswer = answer.promise;
    const secondVisit = renderPage();
    await screen.findByText('pve1');
    await act(async () => answer.resolve(nodes));
    await waitFor(() => expect(localStorage.getItem('homelab-layout/v1/notices/minimized')).not.toContain('pve1'));
    secondVisit.unmount();

    queryClient.clear();
    history = [{ ...poolRow('pve1'), state: 'DEGRADED' }];
    renderPage();
    expect(await screen.findByText(problemText('pve1', 'DEGRADED'))).toBeTruthy();
  });
});
