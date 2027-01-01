import { useCallback, useEffect, useState } from 'react'
import { createFileRoute, Outlet, useMatchRoute, useLocation, useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { queryClient } from '@/lib/query-client'
import ContainerTable, { DOCKER_ENTITY_ICONS_QUERY_KEY } from '@/components/docker/ContainerTable'
import PageStatusBar from '@/components/PageStatusBar'
import { SearchInput } from '@/components/ui/search-input'
import DockerStatusSummary from '@/components/docker/DockerStatusSummary'
import { useTimeSeriesStream } from '@/hooks/useTimeSeriesStream'
import { hasRunningContainer, useDockerInventory } from '@/hooks/useDockerInventory'
import { getDockerEntityIcons, updateContainerIcon, clearContainerIcon } from '@/data/docker/functions'
import { useDockerSettings, useGeneralSettings } from '@/hooks/useSettings'
import { PRELOAD_STALE_TIME, dockerPreloadQueryKey, dockerStatsWindowSeconds, preloadDockerStats } from '@/lib/constants/preload-queries'
import { dockerStatsChannel } from '@/lib/channels/docker-stats'


export const Route = createFileRoute('/docker')({
  ssr: false,
  loader: () => queryClient.query({
    queryKey: DOCKER_ENTITY_ICONS_QUERY_KEY,
    queryFn: () => getDockerEntityIcons(),
    staleTime: 'static',
  }),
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
  const { docker } = useDockerSettings()
  const hash = useLocation({ select: (l) => l.hash })
  const [search, setSearch] = useState('')
  const [scrollToHost, setScrollToHost] = useState<string | null>(null)
  const forgetScrollToHost = useCallback(() => setScrollToHost(null), [])

  // The Docker menu in the header links to a host. A search could hide that host, so it ends here.
  const [followedHash, setFollowedHash] = useState('')
  if (hash !== followedHash) {
    setFollowedHash(hash)
    if (hash.startsWith('host-')) {
      setSearch('')
      setScrollToHost(hash.slice(5))
    }
  }

  // Choosing the same host again changes the address only if the host is no longer in it.
  const navigate = useNavigate()
  useEffect(() => {
    if (hash.startsWith('host-')) void navigate({ to: '.', hash: '', replace: true, resetScroll: false })
  }, [hash, navigate])

  const windowSeconds = dockerStatsWindowSeconds(docker.chartWindowSeconds)
  const qc = useQueryClient()

  const dockerQueryKey = dockerPreloadQueryKey(windowSeconds)

  const preloadFn = useCallback(
    () => qc.query({
      queryKey: dockerQueryKey,
      queryFn: () => preloadDockerStats(windowSeconds),
      staleTime: 0,
    }),
    [qc, windowSeconds],
  )

  const { data: initialData } = useQuery({
    queryKey: dockerQueryKey,
    queryFn: () => preloadDockerStats(windowSeconds),
    staleTime: PRELOAD_STALE_TIME,
  })

  const { data: entityIcons } = useQuery({
    queryKey: DOCKER_ENTITY_ICONS_QUERY_KEY,
    queryFn: () => getDockerEntityIcons(),
    staleTime: 60_000,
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
    windowSeconds,
    updateIntervalMs: general.updateIntervalMs,
    refreshIntervalMs: 60_000,
    initialData,
    expectsRows: hasRunningContainer(inventory),
    debug: developer.streamDebugLogging,
  })

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <PageStatusBar
        left={<DockerStatusSummary inventory={inventory} />}
        right={<SearchInput placeholder="Search containers" value={search} onValueChange={setSearch} />}
      />
      <ContainerTable
        search={search}
        scrollToHost={scrollToHost}
        onScrolledToHost={forgetScrollToHost}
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
