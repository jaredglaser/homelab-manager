import { useMemo, useState } from 'react'
import { useQueries, useQuery, type Query } from '@tanstack/react-query'
import { listZfsNodes } from '@/data/zfs/functions'
import { formatNoticeTime, showsLastData, zfsNodeNotice, type ZfsNodeSummary, type ZfsNoticePlace } from '@/lib/zfs/node-state'
import { zfsDeviceState } from '@/lib/zfs/device-state'
import { latestSampleRows } from '@/lib/utils/zfs-hierarchy-builder'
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

export function useZfsNodeNoticeFormatter(place: ZfsNoticePlace): (node: ZfsNodeSummary, hasBrokenPool?: boolean) => string | null {
  const { general } = useGeneralSettings()
  return useMemo(
    () => (node: ZfsNodeSummary, hasBrokenPool?: boolean) =>
      zfsNodeNotice(node, (ms) => formatNoticeTime(ms, general.use12HourTime), place, hasBrokenPool),
    [general.use12HourTime, place],
  )
}

function hostsWithBrokenPool(latestByEntity: ReadonlyMap<string, ZFSStatsRow>): ReadonlySet<string> {
  const broken = latestSampleRows(latestByEntity.values()).filter(
    (row) => row.entity_type === 'pool' && zfsDeviceState(row.state)?.tone === 'error',
  )
  return new Set(broken.map((row) => row.host))
}

export function useZfsNodeNotices(latestByEntity: ReadonlyMap<string, ZFSStatsRow>): ReadonlyMap<string, string> {
  const { data } = useZfsNodes()
  const format = useZfsNodeNoticeFormatter('zfs-page')
  return useMemo(() => {
    const notices = new Map<string, string>()
    const broken = hostsWithBrokenPool(latestByEntity)
    for (const node of data ?? []) {
      const notice = format(node, broken.has(node.name))
      if (notice !== null) notices.set(node.name, notice)
    }
    return notices
  }, [data, format, latestByEntity])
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

export interface ZfsLastSamples {
  rows: ZFSStatsRow[]
  /** True until every sample has arrived or failed. */
  isLoading: boolean
}

function combineLastSamples(results: { data?: ZFSStatsRow[]; isPending: boolean }[]): ZfsLastSamples {
  return { rows: results.flatMap((result) => result.data ?? NO_ROWS), isLoading: results.some((result) => result.isPending) }
}

/** The last successful sample of each node whose notice says "Showing the last data", one query per node and failure. */
export function useZfsLastSamples(nodes: readonly ZfsNodeSummary[] | undefined, fetchLastSample: ZfsLastSampleFetcher): ZfsLastSamples {
  const held = useMemo(() => (nodes ?? []).filter(showsLastData), [nodes])
  return useQueries({
    queries: held.map((node) => ({
      // The node's state is in the key so that a change fetches again: its pools can have new states by then.
      queryKey: ['zfs-last-sample', node.name, node.lastSuccessAt, node.state],
      queryFn: () => fetchLastSample(node.name, node.lastSuccessAt),
      staleTime: Infinity,
      refetchInterval: (query: Query) => (query.state.status === 'error' ? LAST_SAMPLE_RETRY_MS : false),
    })),
    combine: combineLastSamples,
  })
}

const NO_ROWS: ZFSStatsRow[] = []
const NO_HOSTS: ReadonlySet<string> = new Set()

export type HeldSamples = ReadonlyMap<string, readonly ZFSStatsRow[]>

export interface ZfsShownStats {
  latestByEntity: Map<string, ZFSStatsRow>
  /** Nodes whose rows on screen are their last data, not a live sample. */
  oldHosts: ReadonlySet<string>
  /** Pool rows of nodes shown from their last sample, whose charts stay as an empty window. */
  heldPools: ZFSStatsRow[]
  /** The last sample on screen for each node, carried into the next render. */
  held: HeldSamples
}

const NO_HELD: HeldSamples = new Map()

function hasRates(row: ZFSStatsRow): boolean {
  return row.read_ops_per_sec !== null || row.write_ops_per_sec !== null || row.read_bytes_per_sec !== null || row.write_bytes_per_sec !== null
}

/**
 * While a node shows its last data, live rows replace its last sample only if some carry rates and are newer: a node in `error` keeps writing rows without them.
 * Once it is ok, the first newer live row replaces it, rated or not, since the first sample after a reconnect is blank.
 */
export function holdLastSamples(
  latestByEntity: Map<string, ZFSStatsRow>,
  lastSamples: readonly ZFSStatsRow[],
  nodes: readonly ZfsNodeSummary[] | undefined,
  carried: HeldSamples,
): ZfsShownStats {
  const fetched = new Map<string, ZFSStatsRow[]>()
  for (const row of lastSamples) {
    const rows = fetched.get(row.host)
    if (rows) rows.push(row)
    else fetched.set(row.host, [row])
  }
  const live = [...latestByEntity.values()]
  const newerLive = (host: string, after: number, rated: boolean) =>
    live.some((row) => row.host === host && row.time > after && (!rated || hasRates(row)))
  const held = new Map<string, readonly ZFSStatsRow[]>()
  const showing = new Set<string>()
  for (const node of nodes ?? []) {
    const previous = carried.get(node.name)
    if (showsLastData(node)) {
      showing.add(node.name)
      const rows = fetched.get(node.name)
      const candidate = rows && previous && sameRows(rows, previous) ? previous : rows ?? previous
      if (candidate && !newerLive(node.name, candidate[0].time, true)) held.set(node.name, candidate)
    } else if (previous && !newerLive(node.name, previous[0].time, false)) {
      held.set(node.name, previous)
    }
  }
  if (held.size === 0 && showing.size === 0) return { latestByEntity, oldHosts: NO_HOSTS, heldPools: NO_ROWS, held: NO_HELD }

  const merged = new Map([...latestByEntity].filter(([, row]) => !held.has(row.host)))
  const heldPools: ZFSStatsRow[] = []
  for (const rows of held.values()) {
    for (const row of rows) {
      const key = `${row.host}/${row.entity}`
      const live = latestByEntity.get(key)
      // The numbers can stop while the states still arrive, so the last numbers are shown with the newest state.
      merged.set(key, live && live.state !== null && live.time > row.time ? { ...row, state: live.state } : row)
      if (row.entity_type === 'pool') heldPools.push(row)
    }
  }
  const shownHosts = new Set([...merged.values()].map((row) => row.host))
  const oldHosts = new Set([...showing, ...held.keys()].filter((name) => shownHosts.has(name)))
  return { latestByEntity: merged, oldHosts, heldPools, held }
}

function sameRows(a: readonly ZFSStatsRow[], b: readonly ZFSStatsRow[]): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index])
}

function sameHeld(a: HeldSamples, b: HeldSamples): boolean {
  return a.size === b.size && [...a].every(([host, rows]) => b.get(host) === rows)
}

export function useShownZfsStats(
  latestByEntity: Map<string, ZFSStatsRow>,
  lastSamples: readonly ZFSStatsRow[],
  nodes: readonly ZfsNodeSummary[] | undefined,
): ZfsShownStats {
  const [carried, setCarried] = useState<HeldSamples>(NO_HELD)
  const shown = useMemo(() => holdLastSamples(latestByEntity, lastSamples, nodes, carried), [latestByEntity, lastSamples, nodes, carried])
  if (!sameHeld(shown.held, carried)) setCarried(shown.held)
  return shown
}
