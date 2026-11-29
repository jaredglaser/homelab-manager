import { useMemo } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { listZfsNodes } from '@/data/zfs/functions'
import { formatNoticeTime, showsLastData, zfsNodeNotice, type ZfsNodeSummary } from '@/lib/zfs/node-state'
import type { ZFSStatsRow } from '@/types/zfs'
import { useGeneralSettings } from '@/hooks/useSettings'

export const ZFS_NODES_QUERY_KEY = ['zfs-nodes'] as const

/** The worker updates node states in the database, so the list is polled rather than pushed. */
const ZFS_NODES_REFRESH_MS = 5000

export function useZfsNodes() {
  return useQuery({
    queryKey: ZFS_NODES_QUERY_KEY,
    queryFn: (): Promise<ZfsNodeSummary[]> => listZfsNodes(),
    refetchInterval: ZFS_NODES_REFRESH_MS,
  })
}

export function useZfsNodeNoticeFormatter(): (node: ZfsNodeSummary) => string | null {
  const { general } = useGeneralSettings()
  return useMemo(
    () => (node: ZfsNodeSummary) => zfsNodeNotice(node, (ms) => formatNoticeTime(ms, general.use12HourTime)),
    [general.use12HourTime],
  )
}

/** Notices by node name for the ZFS page host rows. */
export function useZfsNodeNotices(): ReadonlyMap<string, string> {
  const { data } = useZfsNodes()
  const format = useZfsNodeNoticeFormatter()
  return useMemo(() => {
    const notices = new Map<string, string>()
    for (const node of data ?? []) {
      const notice = format(node)
      if (notice !== null) notices.set(node.name, notice)
    }
    return notices
  }, [data, format])
}

/** Rows of the nodes still added, so a removed node drops off the live view. Everything is kept until the list has loaded. */
export function keepAddedNodes<T extends { host: string }>(rows: T[], names: ReadonlySet<string> | null): T[] {
  return names === null ? rows : rows.filter((row) => names.has(row.host))
}

export function useAddedZfsStats<T extends { host: string }>(latestByEntity: Map<string, T>, rows: T[]): { latestByEntity: Map<string, T>; rows: T[] } {
  const { data } = useZfsNodes()
  const names = useMemo(() => (data ? new Set(data.map((node) => node.name)) : null), [data])
  const latest = useMemo(
    () => (names === null ? latestByEntity : new Map([...latestByEntity].filter(([, row]) => names.has(row.host)))),
    [latestByEntity, names],
  )
  const kept = useMemo(() => keepAddedNodes(rows, names), [rows, names])
  return { latestByEntity: latest, rows: kept }
}

export type ZfsLastSampleFetcher = (host: string, at: number) => Promise<ZFSStatsRow[]>

export const LAST_SAMPLE_RETRY_MS = 30_000

function combineLastSamples(results: { data?: ZFSStatsRow[] }[]): ZFSStatsRow[] {
  return results.flatMap((result) => result.data ?? NO_ROWS)
}

/** The last successful sample of each node whose notice says "Showing the last data", one query per node and failure. */
export function useZfsLastSamples(nodes: readonly ZfsNodeSummary[] | undefined, fetchLastSample: ZfsLastSampleFetcher): ZFSStatsRow[] {
  const held = useMemo(() => (nodes ?? []).filter(showsLastData), [nodes])
  return useQueries({
    queries: held.map((node) => ({
      queryKey: ['zfs-last-sample', node.name, node.lastSuccessAt],
      queryFn: () => fetchLastSample(node.name, node.lastSuccessAt),
      staleTime: Infinity,
      refetchInterval: (query: { state: { status: string } }) => (query.state.status === 'error' ? LAST_SAMPLE_RETRY_MS : false),
    })),
    combine: combineLastSamples,
  })
}

const NO_ROWS: ZFSStatsRow[] = []
const NO_HOSTS: ReadonlySet<string> = new Set()

export interface ZfsShownStats {
  latestByEntity: Map<string, ZFSStatsRow>
  /** Nodes whose rows on screen are their last data, not a live sample. */
  oldHosts: ReadonlySet<string>
  /** Pool rows of nodes shown only from their last sample, whose charts stay as an empty window. */
  heldPools: ZFSStatsRow[]
}

/**
 * A node showing its last data keeps its live rows while they are inside the window, and its last sample after they leave it.
 * Live rows win whenever the node has any, so a recovered node never mixes in held ones.
 */
export function holdLastSamples(
  latestByEntity: Map<string, ZFSStatsRow>,
  lastSamples: readonly ZFSStatsRow[],
  nodes: readonly ZfsNodeSummary[] | undefined,
): ZfsShownStats {
  const showing = new Set((nodes ?? []).filter(showsLastData).map((node) => node.name))
  if (showing.size === 0) return { latestByEntity, oldHosts: NO_HOSTS, heldPools: NO_ROWS }
  const liveHosts = new Set([...latestByEntity.values()].map((row) => row.host))
  const merged = new Map(latestByEntity)
  const heldPools: ZFSStatsRow[] = []
  for (const row of lastSamples) {
    if (!showing.has(row.host) || liveHosts.has(row.host)) continue
    merged.set(`${row.host}/${row.entity}`, row)
    if (row.entity_type === 'pool') heldPools.push(row)
  }
  const shownHosts = new Set([...merged.values()].map((row) => row.host))
  const oldHosts = new Set([...showing].filter((name) => shownHosts.has(name)))
  return { latestByEntity: merged, oldHosts, heldPools }
}
