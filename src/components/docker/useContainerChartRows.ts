import { useCallback, useMemo } from 'react';
import { getHistoricalDockerStats } from '@/data/docker/functions';
import { useDockerSettings } from '@/hooks/useDockerSettings';
import { useGeneralSettings } from '@/hooks/useGeneralSettings';
import { useTimeSeriesStream } from '@/hooks/useTimeSeriesStream';
import { dockerStatsChannel } from '@/lib/channels/docker-stats';
import type { DockerStatsRow } from '@/types/docker';

/** More than the chart shows, so its left end never runs empty between two updates. */
const WINDOW_PADDING_SECONDS = 10;
/** For more than this, the server answers with minute averages that can end six minutes ago, and the chart would have a hole before the live rows. */
const MAX_HISTORY_SECONDS = 1800;

/**
 * One container's rows for the whole chart window, kept up to date.
 *
 * @param recentRows - The container's rows that the table already holds, shown until the longer history is loaded.
 */
export function useContainerChartRows(host: string, containerId: string, recentRows: DockerStatsRow[]): DockerStatsRow[] {
  const { general } = useGeneralSettings();
  const { docker } = useDockerSettings();
  const windowSeconds = docker.chartWindowSeconds + WINDOW_PADDING_SECONDS;
  const historySeconds = Math.min(windowSeconds, MAX_HISTORY_SECONDS);

  const preloadFn = useCallback(
    () => getHistoricalDockerStats({ data: { seconds: historySeconds, container: { host, containerId } } }),
    [host, containerId, historySeconds],
  );
  const channel = useMemo(() => ({
    ...dockerStatsChannel,
    revive: (rows: DockerStatsRow[]) => rows.filter((row) => row.host === host && row.container_id === containerId),
  }), [host, containerId]);

  const { rows } = useTimeSeriesStream({
    channel,
    preloadFn,
    getKey: (row) => String(row.time),
    getTime: (row) => row.time,
    getEntity: (row) => `${row.host}/${row.container_id}`,
    windowSeconds,
    updateIntervalMs: general.updateIntervalMs,
    refreshIntervalMs: 60_000,
  });

  const recentStart = recentRows[0]?.time ?? Infinity;
  const reachesAsFarBack = rows.length > 0 && rows[0].time <= recentStart;
  return reachesAsFarBack ? rows : recentRows;
}
