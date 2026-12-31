import { useCallback } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import ZFSPoolsTable from '@/components/zfs/ZFSPoolsTable'
import ZFSPoolAlerts from '@/components/zfs/ZFSPoolAlerts'
import ZFSPoolSpeedCharts from '@/components/zfs/ZFSPoolSpeedCharts'
import ZFSChartsSplit from '@/components/zfs/ZFSChartsSplit'
import PageStatusBar from '@/components/PageStatusBar'
import ZFSStatusSummary from '@/components/zfs/ZFSStatusSummary'
import { useTimeSeriesStream } from '@/hooks/useTimeSeriesStream'
import { useGeneralSettings } from '@/hooks/useSettings'
import { ZFS_PRELOAD_KEY, PRELOAD_STALE_TIME, preloadZFSStats } from '@/lib/constants/preload-queries'
import { zfsStatsChannel } from '@/lib/channels/zfs-stats'
import { getZfsLastSample } from '@/data/zfs/functions'
import { useAddedZfsStats, useShownZfsStats, useZfsLastSamples, useZfsNodeNotices, useZfsNodes, type ZfsLastSampleFetcher } from '@/hooks/useZfsNodes'

export const Route = createFileRoute('/zfs')({
  ssr: false,
  component: ZFSPageContent,
})

const fetchLastSample: ZfsLastSampleFetcher = (host, at) => getZfsLastSample({ data: { host, at } })

function ZFSPageContent() {
  const { general } = useGeneralSettings()

  const preloadFn = useCallback(preloadZFSStats, [])

  const { data: initialData } = useQuery({
    queryKey: ZFS_PRELOAD_KEY,
    queryFn: preloadZFSStats,
    staleTime: PRELOAD_STALE_TIME,
  })

  const { data: nodes } = useZfsNodes()

  const stream = useTimeSeriesStream({
    channel: zfsStatsChannel,
    preloadFn,
    getKey: (row) => `${row.time}_${row.host}_${row.entity}`,
    getTime: (row) => row.time,
    getEntity: (row) => row.host ? `${row.host}/${row.entity}` : row.entity,
    windowSeconds: 90,
    updateIntervalMs: general.updateIntervalMs,
    initialData,
    expectsRows: (nodes ?? []).some((node) => node.state !== 'pending'),
  })
  const live = useAddedZfsStats(stream.latestByEntity, stream.rows)
  const lastSamples = useZfsLastSamples(nodes, fetchLastSample)
  const shown = useShownZfsStats(live.latestByEntity, lastSamples, nodes)
  const nodeNotices = useZfsNodeNotices(shown.latestByEntity)

  // A node without a pool on screen counts only once it has worked: the others have a notice of their own.
  const expectsData = shown.latestByEntity.size > 0 || (nodes ?? []).some((node) => node.state === 'ok')
  const hasPools = shown.heldPools.length > 0 || live.rows.some((row) => row.entity_type === 'pool')

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-y-auto">
      <PageStatusBar left={<ZFSStatusSummary latestByEntity={shown.latestByEntity} nodeNotices={nodeNotices} />} />
      <ZFSPoolAlerts latestByEntity={shown.latestByEntity} />
      <ZFSChartsSplit
        table={
          <ZFSPoolsTable
            latestByEntity={shown.latestByEntity}
            oldHosts={shown.oldHosts}
            hasData={stream.hasData}
            isConnected={stream.isConnected}
            error={stream.error}
            isStale={stream.isStale && expectsData}
            nodeNotices={nodeNotices}
          />
        }
        charts={hasPools ? <ZFSPoolSpeedCharts rows={live.rows} heldPools={shown.heldPools} /> : null}
      />
    </div>
  )
}
