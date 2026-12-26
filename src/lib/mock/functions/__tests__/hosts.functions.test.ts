import { describe, it, expect, afterEach } from 'bun:test'
import {
  MOCK_AGENT_UPDATE_MS,
  MOCK_TLS_ENROLLMENT_MS,
  createPendingHost,
  listAgentsInventory,
  removeHost,
  resetMockHostState,
  rotateHostTls,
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
  afterEach(() => resetMockHostState())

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

  it('refuses a second update, and an enrollment, while one runs', async () => {
    const timers = mockSetTimeout()
    try {
      const [host] = await listAgentsInventory()
      await updateAgent({ hostId: host.id })
      expect(await updateAgent({ hostId: host.id })).toMatchObject({ healthy: false, code: 'update_already_running' })
      expect(await rotateHostTls({ hostId: host.id })).toMatchObject({ started: false, code: 'update_already_running' })
      expect(timers.delays).toHaveLength(1)
    } finally {
      timers.restore()
    }
  })
})

describe('mock rotateHostTls', () => {
  afterEach(() => resetMockHostState())

  it('starts the enrollment at once, shows it running, then publishes the rotation after a moment', async () => {
    const timers = mockSetTimeout()
    let off = () => {}
    const publishedDone = new Promise<AgentInventoryMessage>((resolve) => {
      off = agentInventoryUpdates.on((message) => {
        if (message.entries[0].enrollment?.state === 'done') resolve(message)
      })
    })
    try {
      const [host] = await listAgentsInventory()
      const answer = await rotateHostTls({ hostId: host.id })
      expect(answer).toEqual({ hostId: host.id, at: answer.at, started: true })
      expect(timers.delays).toEqual([MOCK_TLS_ENROLLMENT_MS])
      expect((await listAgentsInventory())[0].enrollment).toEqual({ state: 'running', at: answer.at })

      timers.fireNext()
      const [after] = await listAgentsInventory()
      expect(after.enrollment).toMatchObject({
        state: 'done',
        result: { ok: true, agentUrl: 'https://192.168.1.10:9090', enrolledOverPlainHttp: false, firstVerification: false },
      })
      expect((await publishedDone).entries[0].enrollment).toEqual(after.enrollment)
    } finally {
      off()
      timers.restore()
    }
  })

  it('refuses a second enrollment, and an update, while one runs', async () => {
    const timers = mockSetTimeout()
    try {
      const [host] = await listAgentsInventory()
      await rotateHostTls({ hostId: host.id })
      expect(await rotateHostTls({ hostId: host.id })).toMatchObject({ started: false, code: 'enrollment_already_running' })
      expect(await updateAgent({ hostId: host.id })).toMatchObject({ healthy: false, code: 'enrollment_already_running' })
      expect(timers.delays).toHaveLength(1)
    } finally {
      timers.restore()
    }
  })

  it('lists a host created in the session once its verification starts, half set up, then online at its HTTPS address', async () => {
    const timers = mockSetTimeout()
    try {
      const { host } = await createPendingHost({ name: 'newbox', capabilities: { docker: true } })
      expect((await listAgentsInventory()).map((entry) => entry.name)).toEqual(['homeserver', 'media-server'])

      await rotateHostTls({ hostId: host.id, agentUrl: 'http://10.0.0.9:9090' })
      const running = (await listAgentsInventory()).find((entry) => entry.id === host.id)
      expect(running).toMatchObject({ name: 'newbox', pending: true, status: 'unknown', enrollment: { state: 'running' } })

      timers.fireNext()
      const verified = (await listAgentsInventory()).find((entry) => entry.id === host.id)
      expect(verified).toMatchObject({
        pending: false,
        status: 'online',
        agentUrl: 'https://10.0.0.9:9090',
        enrollment: { state: 'done', result: { ok: true, agentUrl: 'https://10.0.0.9:9090', firstVerification: true } },
      })
    } finally {
      timers.restore()
    }
  })

  it('forgets enrollments and session hosts on reset', async () => {
    const timers = mockSetTimeout()
    try {
      const { host } = await createPendingHost({ name: 'newbox' })
      await rotateHostTls({ hostId: host.id, agentUrl: 'http://10.0.0.9:9090' })
      await rotateHostTls({ hostId: 1 })
      resetMockHostState()
      const entries = await listAgentsInventory()
      expect(entries.map((entry) => entry.name)).toEqual(['homeserver', 'media-server'])
      expect(entries.map((entry) => entry.enrollment)).toEqual([null, null])
    } finally {
      timers.restore()
    }
  })
})
