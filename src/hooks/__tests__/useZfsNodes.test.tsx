import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { zfsNodeNotice, type ZfsNodeSummary } from '@/lib/zfs/node-state'
import type { ZFSStatsRow } from '@/types/zfs'

const node = (name: string, state: ZfsNodeSummary['state']): ZfsNodeSummary => ({
  id: name.length,
  name,
  address: `${name}.lan`,
  port: 2222,
  allowedFrom: null,
  state,
  hostKeyFingerprint: 'SHA256:k',
  seenHostKeyFingerprint: null,
  lastSuccessAt: null,
})

mock.module('@/data/zfs/functions', () => ({
  listZfsNodes: () => Promise.resolve([node('pve1', 'ok'), node('pve2', 'unreachable'), node('pve3', 'key_refused')]),
}))

const NO_ROWS = new Map<string, ZFSStatsRow>()

describe('useZfsNodeNotices', () => {
  it('maps each node that is not collecting normally to its notice, by name', async () => {
    const { useZfsNodeNotices } = await import('@/hooks/useZfsNodes')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useZfsNodeNotices(NO_ROWS), { wrapper })
    await waitFor(() => expect(result.current.size).toBe(2))
    const noticeOf = (summary: ZfsNodeSummary) => zfsNodeNotice(summary, () => '', 'zfs-page') ?? ''
    expect([...result.current.entries()]).toEqual([
      ['pve2', noticeOf(node('pve2', 'unreachable'))],
      ['pve3', noticeOf(node('pve3', 'key_refused'))],
    ])
  })
})

describe('useAddedZfsStats', () => {
  it('drops the rows of a node that was removed, and keeps everything until the node list has loaded', async () => {
    const { useAddedZfsStats } = await import('@/hooks/useZfsNodes')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const rows = [{ host: 'pve1', entity: 'tank' }, { host: 'gone', entity: 'tank' }]
    const latest = new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))
    const { result } = renderHook(() => useAddedZfsStats(latest, rows), { wrapper })
    expect(result.current.rows).toHaveLength(2)
    await waitFor(() => expect(result.current.rows).toEqual([{ host: 'pve1', entity: 'tank' }]))
    expect([...result.current.latestByEntity.keys()]).toEqual(['pve1/tank'])
  })
})

function sampleRow(host: string, entity: string, entityType: ZFSStatsRow['entity_type'], time: number): ZFSStatsRow {
  return {
    time,
    host,
    pool: entity.split('/')[0],
    entity,
    entity_type: entityType,
    indent: entityType === 'pool' ? 0 : 2,
    capacity_alloc: 1e12,
    capacity_free: 3e12,
    read_ops_per_sec: 12,
    write_ops_per_sec: 4,
    read_bytes_per_sec: 4096,
    write_bytes_per_sec: 2048,
    utilization_percent: null,
    state: 'ONLINE',
  }
}

const byEntity = (rows: ZFSStatsRow[]) => new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))
const at = (state: ZfsNodeSummary['state'], name: string, lastSuccessAt: number | null): ZfsNodeSummary => ({ ...node(name, state), lastSuccessAt })

describe('holdLastSamples', () => {
  const failedAt = Date.UTC(2026, 10, 29, 0, 32)
  const lastSample = [sampleRow('pve1', 'tank', 'pool', failedAt), sampleRow('pve1', 'tank/mirror-0', 'vdev', failedAt)]
  const blank = (row: ZFSStatsRow): ZFSStatsRow => ({ ...row, read_ops_per_sec: null, write_ops_per_sec: null, read_bytes_per_sec: null, write_bytes_per_sec: null })
  const NONE = new Map<string, readonly ZFSStatsRow[]>()

  it('keeps the pools and rates of a node that stopped sending once its rows leave the window, marked old', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = byEntity([sampleRow('pve2', 'rpool', 'pool', failedAt + 120_000)])
    const shown = holdLastSamples(live, lastSample, [at('influxdb_missing', 'pve1', failedAt), at('ok', 'pve2', failedAt + 120_000)], NONE)
    expect([...shown.latestByEntity.keys()].sort((a, b) => a.localeCompare(b))).toEqual(['pve1/tank', 'pve1/tank/mirror-0', 'pve2/rpool'])
    expect(shown.latestByEntity.get('pve1/tank')?.read_ops_per_sec).toBe(12)
    expect([...shown.oldHosts]).toEqual(['pve1'])
    expect(shown.heldPools.map((row) => row.entity)).toEqual(['tank'])
  })

  it('shows the held sample whole for a node in error that keeps writing rows without rates', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = byEntity([blank(sampleRow('pve1', 'tank', 'pool', failedAt + 150_000)), blank(sampleRow('pve1', 'rpool', 'pool', failedAt + 150_000))])
    const shown = holdLastSamples(live, lastSample, [at('error', 'pve1', failedAt)], NONE)
    expect([...shown.latestByEntity.values()]).toEqual(lastSample)
    expect([...shown.oldHosts]).toEqual(['pve1'])
  })

  it('gives the held sample the newest known states, and keeps its own where no newer one came', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const faulted = { ...blank(sampleRow('pve1', 'tank', 'pool', failedAt + 5000)), state: 'FAULTED' }
    const stateless = { ...blank(sampleRow('pve1', 'tank/mirror-0', 'vdev', failedAt + 5000)), state: null }
    const older = { ...sampleRow('pve1', 'tank/mirror-0', 'vdev', failedAt - 5000), state: 'FAULTED' }
    const states = (rows: ZFSStatsRow[]) =>
      [...holdLastSamples(byEntity(rows), lastSample, [at('error', 'pve1', failedAt)], NONE).latestByEntity.values()].map((row) => row.state)
    expect(states([faulted, stateless])).toEqual(['FAULTED', 'ONLINE'])
    expect(states([older])).toEqual(['ONLINE', 'ONLINE'])
  })

  it('shows a failed node\'s live rows, marked old, until its sample has loaded', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const liveRow = blank(sampleRow('pve1', 'tank', 'pool', failedAt + 1000))
    const shown = holdLastSamples(byEntity([liveRow]), [], [at('timeout', 'pve1', failedAt)], NONE)
    expect([...shown.latestByEntity.values()]).toEqual([liveRow])
    expect([...shown.oldHosts]).toEqual(['pve1'])
  })

  it('shows a failed node\'s newer live rows once some carry rates, as in a timeout where only zpool status hangs', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const rated = sampleRow('pve1', 'rpool', 'pool', failedAt + 30_000)
    const live = byEntity([rated, blank(sampleRow('pve1', 'tank', 'pool', failedAt + 30_000))])
    const shown = holdLastSamples(live, lastSample, [at('timeout', 'pve1', failedAt)], NONE)
    expect(shown.latestByEntity.get('pve1/rpool')).toBe(rated)
    expect(shown.latestByEntity.has('pve1/tank/mirror-0')).toBe(false)
    expect([...shown.oldHosts]).toEqual(['pve1'])
  })

  it.each(['read_ops_per_sec', 'write_ops_per_sec', 'read_bytes_per_sec', 'write_bytes_per_sec'] as const)('counts a newer live row whose only rate is %s as one with rates', async (field) => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const liveRow = { ...blank(sampleRow('pve1', 'tank', 'pool', failedAt + 30_000)), [field]: 7 }
    const shown = holdLastSamples(byEntity([liveRow]), lastSample, [at('timeout', 'pve1', failedAt)], NONE)
    expect([...shown.latestByEntity.values()]).toEqual([liveRow])
  })

  it('keeps the held sample after the node is ok again until its first newer live row, which may be blank', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const failed = holdLastSamples(new Map(), lastSample, [at('unreachable', 'pve1', failedAt)], NONE)
    const recovered = [at('ok', 'pve1', failedAt + 300_000)]

    const beforeLive = holdLastSamples(new Map(), [], recovered, failed.held)
    expect([...beforeLive.latestByEntity.values()]).toEqual(lastSample)
    expect([...beforeLive.oldHosts]).toEqual(['pve1'])

    const blankRow = blank(sampleRow('pve1', 'tank', 'pool', failedAt + 301_000))
    const released = holdLastSamples(byEntity([blankRow]), [], recovered, beforeLive.held)
    expect([...released.latestByEntity.values()]).toEqual([blankRow])
    expect(released.oldHosts.size).toBe(0)
    expect(released.held.size).toBe(0)
  })

  it('keeps the held sample when the only live rated row in the window is older, from an entity that left the layout', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const oldRow = sampleRow('pve1', 'gone', 'pool', failedAt - 5000)
    for (const state of ['ok', 'unreachable'] as const) {
      const shown = holdLastSamples(byEntity([oldRow]), state === 'ok' ? [] : lastSample, [at(state, 'pve1', failedAt)], new Map([['pve1', lastSample]]))
      expect([...shown.latestByEntity.values()]).toEqual(lastSample)
      expect([...shown.oldHosts]).toEqual(['pve1'])
    }
  })

  it('adds nothing for a node that never sent a sample, a pending node, or a removed one', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = new Map<string, ZFSStatsRow>()
    const carried = new Map([['pve9', lastSample]])
    for (const nodes of [[at('key_refused', 'pve1', null)], [at('pending', 'pve1', failedAt)], [at('unreachable', 'pve8', failedAt)], undefined]) {
      const shown = holdLastSamples(live, lastSample, nodes, carried)
      expect(shown.latestByEntity.size).toBe(0)
      expect(shown.oldHosts.size).toBe(0)
      expect(shown.heldPools).toEqual([])
    }
  })
})

describe('useShownZfsStats', () => {
  it('carries the held sample across renders from failure through recovery, without a blank render', async () => {
    const { useShownZfsStats } = await import('@/hooks/useZfsNodes')
    const failedAt = Date.UTC(2026, 10, 29, 0, 32)
    const lastSample = [sampleRow('pve1', 'tank', 'pool', failedAt)]
    const { result, rerender } = renderHook(
      ({ live, samples, nodes }) => useShownZfsStats(live, samples, nodes),
      { initialProps: { live: new Map<string, ZFSStatsRow>(), samples: lastSample, nodes: [at('error', 'pve1', failedAt)] } },
    )
    expect(result.current.latestByEntity.get('pve1/tank')).toBe(lastSample[0])

    rerender({ live: new Map(), samples: [], nodes: [at('ok', 'pve1', failedAt + 60_000)] })
    expect(result.current.latestByEntity.get('pve1/tank')).toBe(lastSample[0])
    expect([...result.current.oldHosts]).toEqual(['pve1'])

    const liveRow = sampleRow('pve1', 'tank', 'pool', failedAt + 61_000)
    rerender({ live: byEntity([liveRow]), samples: [], nodes: [at('ok', 'pve1', failedAt + 61_000)] })
    expect(result.current.latestByEntity.get('pve1/tank')).toBe(liveRow)
    expect(result.current.oldHosts.size).toBe(0)
  })
})

function lastSampleHarness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const calls: [string, number][] = []
  const pending = new Map<string, (rows: ZFSStatsRow[]) => void>()
  const fetchLastSample = (host: string, lastAt: number) => {
    calls.push([host, lastAt])
    return new Promise<ZFSStatsRow[]>((resolve) => pending.set(`${host}@${lastAt}`, resolve))
  }
  const answer = (host: string, lastAt: number) => act(() => {
    pending.get(`${host}@${lastAt}`)?.([sampleRow(host, 'tank', 'pool', lastAt)])
  })
  return { wrapper, calls, fetchLastSample, answer }
}

describe('useZfsLastSamples', () => {
  it('fetches each node showing its last data once, at its last success, and nothing for the others', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const { wrapper, calls, fetchLastSample, answer } = lastSampleHarness()
    const nodes = [at('unreachable', 'pve3', 5), at('ok', 'pve2', 5), at('key_refused', 'pve1', 7), at('error', 'pve4', null), at('error', 'pve5', 8)]
    const { result, rerender } = renderHook(({ list }) => useZfsLastSamples(list, fetchLastSample), { wrapper, initialProps: { list: nodes } })
    answer('pve3', 5)
    answer('pve1', 7)
    answer('pve5', 8)
    await waitFor(() => expect(result.current.rows.map((row) => row.host)).toEqual(['pve3', 'pve1', 'pve5']))
    expect(calls).toEqual([['pve3', 5], ['pve1', 7], ['pve5', 8]])

    rerender({ list: [at('ok', 'pve1', 9), at('ok', 'pve3', 9), at('ok', 'pve5', 9)] })
    expect(result.current.rows).toEqual([])
    expect(calls).toHaveLength(3)
  })

  it('keeps a held node\'s rows while a second node\'s sample loads', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const { wrapper, fetchLastSample, answer } = lastSampleHarness()
    const { result, rerender } = renderHook(({ list }) => useZfsLastSamples(list, fetchLastSample), { wrapper, initialProps: { list: [at('unreachable', 'pve1', 5)] } })
    answer('pve1', 5)
    await waitFor(() => expect(result.current.rows.map((row) => row.host)).toEqual(['pve1']))

    rerender({ list: [at('unreachable', 'pve1', 5), at('timeout', 'pve3', 7)] })
    expect(result.current.rows.map((row) => row.host)).toEqual(['pve1'])
    answer('pve3', 7)
    await waitFor(() => expect(result.current.rows.map((row) => row.host)).toEqual(['pve1', 'pve3']))
  })

  it('shows the new sample when a node fails, recovers and fails again', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const { wrapper, calls, fetchLastSample, answer } = lastSampleHarness()
    const { result, rerender } = renderHook(({ list }) => useZfsLastSamples(list, fetchLastSample), { wrapper, initialProps: { list: [at('unreachable', 'pve1', 5)] } })
    answer('pve1', 5)
    await waitFor(() => expect(result.current.rows.map((row) => row.time)).toEqual([5]))
    rerender({ list: [at('ok', 'pve1', 60)] })
    rerender({ list: [at('unreachable', 'pve1', 60)] })
    answer('pve1', 60)
    await waitFor(() => expect(result.current.rows.map((row) => row.time)).toEqual([60]))
    expect(calls).toEqual([['pve1', 5], ['pve1', 60]])
  })

  it('asks for the sample again when the node fails in another way, for the states that came since', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const { wrapper, calls, fetchLastSample } = lastSampleHarness()
    const { rerender } = renderHook(({ list }) => useZfsLastSamples(list, fetchLastSample), { wrapper, initialProps: { list: [at('error', 'pve1', 5)] } })
    rerender({ list: [at('unreachable', 'pve1', 5)] })
    await waitFor(() => expect(calls).toEqual([['pve1', 5], ['pve1', 5]]))
  })

  it('does not fetch a held sample again when the page is opened again', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const { wrapper, calls, fetchLastSample, answer } = lastSampleHarness()
    const list = [at('unreachable', 'pve1', 5)]
    const first = renderHook(() => useZfsLastSamples(list, fetchLastSample), { wrapper })
    answer('pve1', 5)
    await waitFor(() => expect(first.result.current.rows).toHaveLength(1))
    first.unmount()
    const second = renderHook(() => useZfsLastSamples(list, fetchLastSample), { wrapper })
    expect(second.result.current.rows).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })

  describe('refetching', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it('never fetches a sample again once it has loaded', async () => {
      const { useZfsLastSamples, LAST_SAMPLE_RETRY_MS } = await import('@/hooks/useZfsNodes')
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      let attempts = 0
      const fetchLastSample = (host: string, lastAt: number) => {
        attempts += 1
        return Promise.resolve([sampleRow(host, 'tank', 'pool', lastAt)])
      }
      const { result } = renderHook(() => useZfsLastSamples([at('unreachable', 'pve1', 5)], fetchLastSample), { wrapper })
      await waitFor(() => expect(result.current.rows).toHaveLength(1))
      act(() => {
        jest.advanceTimersByTime(LAST_SAMPLE_RETRY_MS * 4)
      })
      expect(attempts).toBe(1)
    })

    it('tries again after LAST_SAMPLE_RETRY_MS', async () => {
      const { useZfsLastSamples, LAST_SAMPLE_RETRY_MS } = await import('@/hooks/useZfsNodes')
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
      let attempts = 0
      const fetchLastSample = (host: string, lastAt: number) => {
        attempts += 1
        return attempts === 1 ? Promise.reject(new Error('database down')) : Promise.resolve([sampleRow(host, 'tank', 'pool', lastAt)])
      }
      const { result } = renderHook(() => useZfsLastSamples([at('unreachable', 'pve1', 5)], fetchLastSample), { wrapper })
      await waitFor(() => expect(client.getQueryState(['zfs-last-sample', 'pve1', 5, 'unreachable'])?.status).toBe('error'))
      expect(result.current.rows).toEqual([])
      act(() => {
        jest.advanceTimersByTime(LAST_SAMPLE_RETRY_MS - 1000)
      })
      expect(attempts).toBe(1)
      act(() => {
        jest.advanceTimersByTime(2000)
      })
      expect(attempts).toBe(2)
      await waitFor(() => expect(result.current.rows).toHaveLength(1))
    })
  })
})
