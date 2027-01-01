import { beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { createElement, type ReactNode } from 'react';
import { createStore, Provider } from 'jotai';
import { act, renderHook, waitFor } from '@testing-library/react';
import { rawSettingsAtom } from '@/hooks/settingsAtom';
import { SETTINGS_KEYS } from '@/lib/constants/settings-keys';
import { resolveStatsTier } from '@/lib/database/repositories/stats-repository';
import { statsTopic } from '@/lib/mux/protocol';
import { FakeMuxConnection } from '@/lib/test/fake-mux';
import { mockModule } from '@/lib/test/mock-module';
import type * as DockerFunctions from '@/data/docker/functions';
import type * as MuxConnection from '@/lib/mux/mux-connection';
import type { DockerStatsRow } from '@/types/docker';

const fakeMux = new FakeMuxConnection();
mockModule<typeof MuxConnection>('@/lib/mux/mux-connection', (real) => ({
  ...real,
  muxConnection: fakeMux,
}));

const readHistory = mock<(request: unknown) => Promise<DockerStatsRow[]>>();
mockModule<typeof DockerFunctions>('@/data/docker/functions', (real) => ({
  ...real,
  getHistoricalDockerStats: readHistory,
}));

const { useContainerChartRows } = await import('../useContainerChartRows');

const NOW = Math.floor(Date.now() / 1000) * 1000;

function makeRow(secondsAgo: number, host = 'alpha', containerId = 'web'): DockerStatsRow {
  return {
    time: NOW - secondsAgo * 1000,
    host,
    container_id: containerId,
    container_name: containerId,
    image: 'nginx',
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

const secondsAgo = (rows: DockerStatsRow[]) => rows.map((row) => (NOW - row.time) / 1000);
const sendLive = (...rows: DockerStatsRow[]) => act(() => fakeMux.emitWire(statsTopic('docker'), 'data', rows));

beforeEach(() => {
  fakeMux.subscriptions.clear();
  fakeMux.status = { connected: true, error: null };
  readHistory.mockReset();
});

describe('useContainerChartRows', () => {
  it('shows the rows of the table until the history of the whole chart window is loaded', async () => {
    const reply = Promise.withResolvers<DockerStatsRow[]>();
    readHistory.mockReturnValue(reply.promise);
    const recent = [makeRow(40), makeRow(2)];
    const { result } = renderHook(() => useContainerChartRows('alpha', 'web', recent));

    sendLive(makeRow(1));
    expect(result.current).toBe(recent);
    expect(readHistory).toHaveBeenCalledWith({ data: { seconds: 310, container: { host: 'alpha', containerId: 'web' } } });

    reply.resolve([makeRow(300), makeRow(40), makeRow(2)]);
    await waitFor(() => expect(secondsAgo(result.current)).toEqual([300, 40, 2]));
  });

  it('asks for the measured rows, not for averages, also at the longest chart window', async () => {
    readHistory.mockResolvedValue([]);
    const store = createStore();
    store.set(rawSettingsAtom, { [SETTINGS_KEYS.docker.chartWindowSeconds]: '1800' });
    renderHook(() => useContainerChartRows('alpha', 'web', []), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(Provider, { store }, children),
    });

    await waitFor(() => expect(readHistory).toHaveBeenCalledTimes(1));
    const { seconds } = (readHistory.mock.calls[0][0] as { data: { seconds: number } }).data;
    expect(seconds).toBeGreaterThan(310);
    expect(resolveStatsTier('docker_stats', seconds).relation).toBe('docker_stats');
  });

  it('adds the live rows of its own container only', async () => {
    readHistory.mockResolvedValue([makeRow(300), makeRow(2)]);
    const { result } = renderHook(() => useContainerChartRows('alpha', 'web', []));
    await waitFor(() => expect(result.current).toHaveLength(2));

    sendLive(makeRow(1.5, 'beta', 'web'), makeRow(1.4, 'alpha', 'db'), makeRow(1));
    expect(secondsAgo(result.current)).toEqual([300, 2, 1]);
  });

  it('loads the history again every minute', async () => {
    jest.useFakeTimers();
    try {
      readHistory.mockResolvedValue([makeRow(300), makeRow(2)]);
      const { unmount } = renderHook(() => useContainerChartRows('alpha', 'web', []));
      await act(async () => { jest.advanceTimersByTime(55_000); });
      expect(readHistory).toHaveBeenCalledTimes(1);

      await act(async () => { jest.advanceTimersByTime(10_000); });
      expect(readHistory).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps showing the rows of the table when the history cannot be loaded', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    readHistory.mockRejectedValue(new Error('no answer'));
    const { result, rerender } = renderHook(({ recent }) => useContainerChartRows('alpha', 'web', recent), {
      initialProps: { recent: [makeRow(40), makeRow(2)] },
    });
    await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));

    sendLive(makeRow(1));
    rerender({ recent: [makeRow(40), makeRow(2), makeRow(1)] });
    expect(secondsAgo(result.current)).toEqual([40, 2, 1]);
    errorSpy.mockRestore();
  });
});
