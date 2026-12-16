import { describe, it, expect, afterEach } from 'bun:test'
import {
  MOCK_AGENT_UPDATE_MS,
  listAgentsInventory,
  removeHost,
  resetMockAgentUpdates,
  updateAgent,
  updateHost,
} from '@/lib/mock/functions/hosts.functions'
import { agentInventoryUpdates } from '@/lib/mock/live-updates'
import { mockSetTimeout } from '@/lib/test/mock-timers'
import type { AgentInventoryMessage } from '@/lib/channels/agent-inventory'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'

describe('mock updateHost', () => {
  it('keeps the stored host and applies the edited URL', async () => {
    const [, stored] = await listAgentsInventory()
    const updated = await updateHost({ hostId: stored.id, name: stored.name, agentUrl: 'http://10.0.0.9:9090' })
    expect(updated).toMatchObject({ id: stored.id, name: stored.name, agentUrl: 'http://10.0.0.9:9090', status: 'healthy' })
    expect(updated.capabilities).toEqual({ docker: true })
    expect(updated.createdAt).toBe('2026-02-01T14:30:00Z')
  })

  it('does not change what the inventory serves', async () => {
    const [first] = await listAgentsInventory()
    await updateHost({ hostId: first.id, name: first.name, agentUrl: 'http://10.0.0.9:9090' })
    expect((await listAgentsInventory())[0].agentUrl).toBe(first.agentUrl)
  })

  it('builds a host for an id that is not in the fixed set', async () => {
    const built = await updateHost({ hostId: 999, name: 'new', agentUrl: 'http://10.0.0.8:9090' })
    expect(built).toMatchObject({ id: 999, name: 'new', agentUrl: 'http://10.0.0.8:9090' })
  })
})

describe('mock removeHost', () => {
  it('removes a host in the fixed set', async () => {
    const [first] = await listAgentsInventory()
    expect(await removeHost({ hostId: first.id })).toEqual({ success: true })
  })

  it('refuses an unknown id as the server does', async () => {
    const attempt = removeHost({ hostId: 999 })
    await expect(attempt).rejects.toBeInstanceOf(TaggedServerError)
    await expect(attempt).rejects.toMatchObject({ code: 'host_not_found' })
  })

  it('refuses a pending-only removal of a host that is not pending', async () => {
    const settled = (await listAgentsInventory()).find((h) => !h.pending)!
    await expect(removeHost({ hostId: settled.id, expectStatus: 'pending' })).rejects.toMatchObject({ code: 'host_not_pending' })
  })
})

describe('mock updateAgent', () => {
  afterEach(() => resetMockAgentUpdates())

  it('starts the update at once, shows it running, then publishes the success after a moment', async () => {
    const timers = mockSetTimeout()
    let off = () => {}
    const publishedDone = new Promise<AgentInventoryMessage>((resolve) => {
      off = agentInventoryUpdates.on((message) => {
        if (message.entries[0].update?.state === 'done') resolve(message)
      })
    })
    try {
      const [host] = await listAgentsInventory()
      const answer = await updateAgent({ hostId: host.id })
      expect(answer).toMatchObject({ hostId: host.id, healthy: true, outcome: 'started' })
      expect(timers.delays).toEqual([MOCK_AGENT_UPDATE_MS])
      expect((await listAgentsInventory())[0].update).toEqual({ state: 'running', at: answer.at })

      timers.fireNext()
      const [after] = await listAgentsInventory()
      expect(after.update).toMatchObject({ state: 'done', result: { healthy: true, outcome: 'updated', version: '0.1.0' } })
      expect((await publishedDone).entries[0].update).toEqual(after.update)
    } finally {
      off()
      timers.restore()
    }
  })

  it('refuses a second update while one runs', async () => {
    const timers = mockSetTimeout()
    try {
      const [host] = await listAgentsInventory()
      await updateAgent({ hostId: host.id })
      expect(await updateAgent({ hostId: host.id })).toMatchObject({ healthy: false, code: 'update_already_running', message: '' })
      expect(timers.delays).toHaveLength(1)
    } finally {
      timers.restore()
    }
  })
})
