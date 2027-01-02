import { useCallback, useEffect } from 'react'
import { createFileRoute, Outlet, useMatchRoute, useLocation } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queryClient } from '@/lib/query-client'
import ContainerTable, { DOCKER_ENTITY_ICONS_QUERY_KEY } from '@/components/docker/ContainerTable'
import PageStatusBar from '@/components/PageStatusBar'
import DockerStatusSummary from '@/components/docker/DockerStatusSummary'
import { useTimeSeriesStream } from '@/hooks/useTimeSeriesStream'
import { hasRunningContainer, useDockerInventory } from '@/hooks/useDockerInventory'
import { getDockerEntityIcons, updateContainerIcon, clearContainerIcon } from '@/data/docker/functions'
import { useGeneralSettings } from '@/hooks/useSettings'
import { DOCKER_PRELOAD_KEY, DOCKER_SPARKLINE_BUFFER_SECONDS, PRELOAD_STALE_TIME, preloadDockerStats } from '@/lib/constants/preload-queries'
import { dockerStatsChannel } from '@/lib/channels/docker-stats'


export const Route = createFileRoute('/docker')({
  ssr: false,
  // A loader that fails replaces the page with an error, and the page works without icons. The query below goes on trying to load them.
  loader: () => queryClient.query({
    queryKey: DOCKER_ENTITY_ICONS_QUERY_KEY,
    queryFn: () => getDockerEntityIcons(),
    staleTime: 'static',
  }).catch(() => undefined),
  component: DockerLayout,
})

function DockerLayout() {
  const matchRoute = useMatchRoute()
  const isExactDockerRoute = matchRoute({ to: '/docker' })

  if (!isExactDockerRoute) return <Outlet />
  return <DockerContainersPage />
}

function DockerContainersPage() {
  const { general, developer } = useGeneralSettings()
  const hash = useLocation({ select: (l) => l.hash })

  useEffect(() => {
    if (!hash?.startsWith('host-')) return
    const hostName = hash.slice(5)
    const el = document.querySelector<HTMLElement>(`[data-host-id="${hostName}"]`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    const raf = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-host-id="${hostName}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    return () => cancelAnimationFrame(raf)
  }, [hash])
  const qc = useQueryClient()

  const preloadFn = useCallback(
    () => qc.query({
      queryKey: DOCKER_PRELOAD_KEY,
      queryFn: preloadDockerStats,
      staleTime: 0,
    }),
    [qc],
  )

  const { data: initialData } = useQuery({
    queryKey: DOCKER_PRELOAD_KEY,
    queryFn: preloadDockerStats,
    staleTime: PRELOAD_STALE_TIME,
  })

  const { data: entityIcons } = useQuery({
    queryKey: DOCKER_ENTITY_ICONS_QUERY_KEY,
    queryFn: () => getDockerEntityIcons(),
    staleTime: 60_000,
    retry: true,
  })

  const handleIconChange = useCallback(
    async (serviceKeyEntity: string, iconSlug: string | null) => {
      if (iconSlug === null) {
        await clearContainerIcon({ data: { serviceKeyEntity } });
      } else {
        await updateContainerIcon({ data: { serviceKeyEntity, iconSlug } });
      }
      await qc.invalidateQueries({ queryKey: DOCKER_ENTITY_ICONS_QUERY_KEY })
    },
    [qc],
  )

  const { inventory, isConnected: isInventoryConnected, error: inventoryError } = useDockerInventory()

  const stream = useTimeSeriesStream({
    channel: dockerStatsChannel,
    preloadFn,
    getKey: (row) => `${row.time}_${row.host}_${row.container_id}`,
    getTime: (row) => row.time,
    getEntity: (row) => `${row.host}/${row.container_id}`,
    windowSeconds: DOCKER_SPARKLINE_BUFFER_SECONDS,
    updateIntervalMs: general.updateIntervalMs,
    refreshIntervalMs: 60_000,
    initialData,
    expectsRows: hasRunningContainer(inventory),
    debug: developer.streamDebugLogging,
  })

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <PageStatusBar left={<DockerStatusSummary inventory={inventory} />} />
      <ContainerTable
        inventory={inventory}
        isInventoryConnected={isInventoryConnected}
        inventoryError={inventoryError}
        latestByEntity={stream.latestByEntity}
        rows={stream.rows}
        hasData={stream.hasData}
        isConnected={stream.isConnected}
        error={stream.error}
        isStale={stream.isStale}
        staleEntities={stream.staleEntities}
        entityIcons={entityIcons ?? {}}
        onIconChange={handleIconChange}
      />
    </div>
  )
}
