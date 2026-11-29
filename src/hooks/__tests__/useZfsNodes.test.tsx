import { describe, expect, it, mock } from 'bun:test'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { ZfsNodeSummary } from '@/lib/zfs/node-state'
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
  listZfsNodes: () => Promise.resolve([node('pve1', 'ok'), node('pve2', 'unreachable'), node('pve3', 'influxdb_missing')]),
}))

describe('useZfsNodeNotices', () => {
  it('maps each node that is not collecting normally to its notice, by name', async () => {
    const { useZfsNodeNotices } = await import('@/hooks/useZfsNodes')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useZfsNodeNotices(), { wrapper })
    await waitFor(() => expect(result.current.size).toBe(2))
    expect([...result.current.entries()]).toEqual([
      ['pve2', "Can't reach pve2 over SSH on port 2222."],
      ['pve3', 'pve3 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node.'],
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
  }
}

const byEntity = (rows: ZFSStatsRow[]) => new Map(rows.map((row) => [`${row.host}/${row.entity}`, row]))
const at = (state: ZfsNodeSummary['state'], name: string, lastSuccessAt: number | null): ZfsNodeSummary => ({ ...node(name, state), lastSuccessAt })

describe('holdLastSamples', () => {
  const failedAt = Date.UTC(2026, 10, 29, 0, 32)
  const lastSample = [sampleRow('pve1', 'tank', 'pool', failedAt), sampleRow('pve1', 'tank/mirror-0', 'vdev', failedAt)]

  it('keeps the pools and rates of a node that stopped sending once its rows leave the window, marked old', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = byEntity([sampleRow('pve2', 'rpool', 'pool', failedAt + 120_000)])
    const shown = holdLastSamples(live, lastSample, [at('influxdb_missing', 'pve1', failedAt), at('ok', 'pve2', failedAt + 120_000)])
    expect([...shown.latestByEntity.keys()].sort((a, b) => a.localeCompare(b))).toEqual(['pve1/tank', 'pve1/tank/mirror-0', 'pve2/rpool'])
    expect(shown.latestByEntity.get('pve1/tank')?.read_ops_per_sec).toBe(12)
    expect([...shown.oldHosts]).toEqual(['pve1'])
    expect(shown.heldPools.map((row) => row.entity)).toEqual(['tank'])
  })

  it('shows live rows instead of the held sample once the node is ok again', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = byEntity([sampleRow('pve1', 'tank', 'pool', failedAt + 300_000)])
    const shown = holdLastSamples(live, lastSample, [at('ok', 'pve1', failedAt + 300_000)])
    expect([...shown.latestByEntity.values()]).toEqual([sampleRow('pve1', 'tank', 'pool', failedAt + 300_000)])
    expect(shown.oldHosts.size).toBe(0)
    expect(shown.heldPools).toEqual([])
  })

  it('prefers the live rows of a failed node while it still has some in the window, and marks them old', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const liveRow = { ...sampleRow('pve1', 'tank', 'pool', failedAt + 1000), read_ops_per_sec: null }
    const shown = holdLastSamples(byEntity([liveRow]), lastSample, [at('timeout', 'pve1', failedAt)])
    expect([...shown.latestByEntity.values()]).toEqual([liveRow])
    expect([...shown.oldHosts]).toEqual(['pve1'])
    expect(shown.heldPools).toEqual([])
  })

  it('adds nothing for a node that never sent a sample, a pending node, or a removed one', async () => {
    const { holdLastSamples } = await import('@/hooks/useZfsNodes')
    const live = new Map<string, ZFSStatsRow>()
    for (const nodes of [[at('key_refused', 'pve1', null)], [at('pending', 'pve1', failedAt)], [at('unreachable', 'pve9', failedAt)], undefined]) {
      const shown = holdLastSamples(live, lastSample, nodes)
      expect(shown.latestByEntity.size).toBe(0)
      expect(shown.oldHosts.size).toBe(0)
      expect(shown.heldPools).toEqual([])
    }
  })
})

describe('useZfsLastSamples', () => {
  it('fetches the last sample of the nodes showing their last data only, and nothing when there are none', async () => {
    const { useZfsLastSamples } = await import('@/hooks/useZfsNodes')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const rows = [sampleRow('pve1', 'tank', 'pool', 1)]
    const calls: string[][] = []
    const fetchLastSamples = (hosts: string[]) => {
      calls.push(hosts)
      return Promise.resolve(rows)
    }
    const nodes = [at('unreachable', 'pve3', 5), at('ok', 'pve2', 5), at('key_refused', 'pve1', 5), at('error', 'pve4', null)]
    const { result, rerender } = renderHook(({ list }) => useZfsLastSamples(list, fetchLastSamples), { wrapper, initialProps: { list: nodes } })
    await waitFor(() => expect(result.current).toBe(rows))
    expect(calls).toEqual([['pve1', 'pve3']])

    rerender({ list: [at('ok', 'pve1', 9), at('ok', 'pve3', 9)] })
    expect(result.current).toEqual([])
    expect(calls).toHaveLength(1)
  })
})
