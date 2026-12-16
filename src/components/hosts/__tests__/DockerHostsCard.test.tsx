import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test'
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session'
import { OPERATOR_DENIED_COPY, VIEWER_DENIED_COPY } from '@/hooks/useAuth'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { setupUser, type TestUser } from '@/lib/test/user-event'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { mockModule } from '@/lib/test/mock-module'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'
import { DASHBOARD_UNREACHABLE_MESSAGE, HOST_CREATE_FAILED_MESSAGE, HOST_REMOVE_FAILED_MESSAGE } from '@/lib/errors/server-fn-error-copy'
import { tlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
// Registers RTL auto-cleanup: without it, earlier tests' renders stay mounted and
// screen.* queries and clicks leak into whichever wizard was mounted first.
import '@/lib/test/testing-library'
import type { HostListItem } from '@/lib/hosts/host-utils'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { HealthCheckResult } from '@/data/hosts/handlers'
import type { TlsFailureCode } from '@homelab-manager/agent/types'

// Register module mocks before any component import: a mock.module call made
// after the module graph has loaded leaves it wired to the real server fns.
const toasts: Array<{ message: string; severity?: string }> = []

mockModule<typeof import('@/hooks/toastAtom')>('@/hooks/toastAtom', (real) => ({
  ...real,
  useToast: () => ({
    showToast: (message: string, severity?: string) => {
      toasts.push({ message, severity })
    },
  }),
}))

const makeHost = (overrides?: Partial<HostListItem>): HostListItem => ({
  id: 1,
  name: 'server1',
  agentUrl: 'http://192.168.1.10:9090',
  capabilities: { docker: true, zfs: false },
  agentVersion: '1.2.3',
  agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
  agentImageTag: 'latest',
  status: 'healthy',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  ...overrides,
})

// The rotate flow returns its failures as data now, so a failure is a resolved result, not a throw.
type RotateTlsResult =
  | { ok: true; hostId: number; agentUrl: string; enrolledOverPlainHttp?: boolean }
  | { ok: false; code: TlsFailureCode; message: string }
let rotateTlsResult: Promise<RotateTlsResult> = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://server1:9090' })
let rotateTlsCalls: Array<{ data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean } }> = []
// When set, rotateHostTls returns this manually-settled promise instead.
let rotateTlsGate: Promise<RotateTlsResult> | null = null

const rotateHostTls = (data: {
  data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean }
}): Promise<RotateTlsResult> => {
  rotateTlsCalls.push(data)
  return rotateTlsGate ?? rotateTlsResult
}

type CreatePendingHostResult = { host: HostListItem; publicJwk: Record<string, string> }
let createPendingHostResult: Promise<CreatePendingHostResult> = Promise.resolve({
  host: makeHost({ status: 'pending' }),
  publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
})
let createPendingHostCalls: Array<{ name: string }> = []
let createPendingHostResumeIds: Array<number | undefined> = []

// The stored hosts the inventory is built from. Creating a pending host lands its row in this list with
// the response status, like the real server, so the card's live-status checks see it.
let hostsRows: HostListItem[] = [makeHost()]
let listHostsGate: Promise<HostListItem[]> | null = null
const listHostsQueue: Array<Promise<HostListItem[]>> = []

const INVENTORY_STATUS: Record<HostListItem['status'], AgentInventoryEntry['status']> = {
  healthy: 'online',
  pending: 'unknown',
  unhealthy: 'offline',
  error: 'unreachable',
}

function toInventoryEntry(host: HostListItem): AgentInventoryEntry {
  return {
    id: host.id,
    name: host.name,
    agentUrl: host.agentUrl,
    capabilities: host.capabilities,
    pending: host.status === 'pending',
    status: INVENTORY_STATUS[host.status],
    version: host.agentVersion,
    agentImage: host.agentImage,
    agentImageTag: host.agentImageTag,
    agentImageDigest: null,
    agentOutOfDate: false,
    failure: null,
    update: null,
    checkedAt: host.updatedAt,
  }
}

const listAgentsInventory = (): Promise<AgentInventoryEntry[]> =>
  (listHostsQueue.shift() ?? listHostsGate ?? Promise.resolve(hostsRows)).then((rows) => rows.map(toInventoryEntry))

const createPendingHost = (data: { data: { name: string; resumeHostId?: number; capabilities?: { docker?: boolean } } }): Promise<CreatePendingHostResult> => {
  createPendingHostCalls.push({ name: data.data.name })
  createPendingHostResumeIds.push(data.data.resumeHostId)
  return createPendingHostResult.then((res) => {
    hostsRows = hostsRows.some((h) => h.id === res.host.id)
      ? hostsRows.map((h) => (h.id === res.host.id ? res.host : h))
      : [...hostsRows, res.host]
    return res
  })
}

// Production falls back to fixed copy when a rejection is not an Error, so the tests must be able to reject with one.
const rejectWith = (reason: unknown): Promise<never> =>
  // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
  Promise.reject(reason)

let removeHostCalls: number[] = []
let removeHostData: Array<{ hostId: number; expectStatus?: 'pending' }> = []
// When set, removeHost rejects with this error instead of resolving.
let removeHostError: unknown = null
const removeHost = (data: { data: { hostId: number; expectStatus?: 'pending' } }): Promise<{ success: boolean }> => {
  removeHostCalls.push(data.data.hostId)
  removeHostData.push(data.data)
  if (removeHostError != null) return rejectWith(removeHostError)
  return Promise.resolve({ success: true })
}

let updateHostCalls: Array<{ hostId: number; agentUrl?: string }> = []
let updateHostError: unknown = null
let updateHostGate: Promise<HostListItem> | null = null
const updateHost = (data: { data: { hostId: number; agentUrl?: string } }): Promise<HostListItem> => {
  updateHostCalls.push({ hostId: data.data.hostId, agentUrl: data.data.agentUrl })
  if (updateHostError != null) return rejectWith(updateHostError)
  const row = hostsRows.find((h) => h.id === data.data.hostId) ?? makeHost()
  return updateHostGate ?? Promise.resolve({ ...row, agentUrl: data.data.agentUrl ?? row.agentUrl })
}

const healthCheckCalls: number[] = []
let healthCheckResult: Promise<HealthCheckResult> = Promise.resolve({ hostId: 1, healthy: true })

const keypairCalls: Array<{ op: 'view' | 'rotate'; hostId: number }> = []
let keypairError: unknown = null
const getHostPublicJwk = (data: { data: { hostId: number } }): Promise<{ publicJwk: Record<string, string>; fingerprint: string }> => {
  keypairCalls.push({ op: 'view', hostId: data.data.hostId })
  if (keypairError != null) return rejectWith(keypairError)
  return Promise.resolve({ publicJwk: { kty: 'OKP', x: 'viewed-key' }, fingerprint: 'AB:CD:EF' })
}
const rotateHostKeypair = (data: { data: { hostId: number } }): Promise<{ hostId: number; publicJwk: Record<string, string> }> => {
  keypairCalls.push({ op: 'rotate', hostId: data.data.hostId })
  if (keypairError != null) return rejectWith(keypairError)
  return Promise.resolve({ hostId: data.data.hostId, publicJwk: { kty: 'OKP', x: 'rotated-key' } })
}

mock.module('@/lib/mux/use-mux-channel', () => ({
  useMuxChannel: () => ({ isConnected: true, error: null }),
}))

mock.module('@/data/zfs/functions', () => ({
  listZfsNodes: () => Promise.resolve([]),
}))

mock.module('@/data/hosts/functions', () => ({
  listAgentsInventory,
  updateAgent: () => Promise.reject(new Error('updateAgent is not under test here')),
  createPendingHost,
  removeHost,
  checkHostHealth: (data: { data: { hostId: number } }) => {
    healthCheckCalls.push(data.data.hostId)
    return healthCheckResult
  },
  updateHost,
  getHostPublicJwk: (data: { data: { hostId: number } }) => getHostPublicJwk(data),
  rotateHostKeypair: (data: { data: { hostId: number } }) => rotateHostKeypair(data),
  rotateHostTls: (data: { data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean } }) =>
    rotateHostTls(data),
}))

let lastQueryClient: QueryClient | null = null

const newQueryClient = () => new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})

function mountCard(queryClient: QueryClient) {
  const { default: DockerHostsCard } = require('@/components/hosts/DockerHostsCard') as typeof import('@/components/hosts/DockerHostsCard')
  return render(
    <QueryClientProvider client={queryClient}>
      <DockerHostsCard />
    </QueryClientProvider>,
  )
}

function renderCard(): void {
  const queryClient = newQueryClient()
  lastQueryClient = queryClient
  mountCard(queryClient)
}

const inventoryKey = () =>
  (require('@/hooks/useAgentInventory') as typeof import('@/hooks/useAgentInventory')).AGENTS_INVENTORY_QUERY_KEY

const ADD_DOCKER_HOST = 'Add Docker host'

async function renderWizard(user: TestUser): Promise<void> {
  renderCard()
  await user.click(await screen.findByRole('button', { name: ADD_DOCKER_HOST }))
}

beforeEach(() => {
  rotateTlsGate = null
  rotateTlsCalls.length = 0
  removeHostCalls.length = 0
  removeHostData.length = 0
  removeHostError = null
  updateHostError = null
  updateHostGate = null
  listHostsGate = null
  listHostsQueue.length = 0
  keypairError = null
  keypairCalls.length = 0
  healthCheckCalls.length = 0
  updateHostCalls.length = 0
  createPendingHostCalls.length = 0
  createPendingHostResumeIds = []
  toasts.length = 0
  hostsRows = [makeHost()]
  rotateTlsResult = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://server1:9090' })
  createPendingHostResult = Promise.resolve({
    host: makeHost({ status: 'pending' }),
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
  })
  healthCheckResult = Promise.resolve({ hostId: 1, healthy: true })
})

beforeEach(() => {
  seedSession('admin')
})

describe('DockerHostsCard rotate TLS toasts', () => {
  it('shows the pinned success toast after a successful rotation', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    rotateTlsResult = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://server1:9090' })

    await user.click(screen.getByLabelText('Rotate TLS on server1'))

    await waitFor(() => {
      expect(
        toasts.some((t) => t.message === 'TLS certificate rotated for https://server1:9090. The agent is now serving the new certificate.'),
      ).toBe(true)
    })
    expect(rotateTlsCalls).toEqual([{ data: { hostId: 1 } }])
  })

  it('shows the pinned fallback toast when rotation fails without an Error', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    rotateTlsResult = rejectWith('boom')
    // The mock hands this promise out only on click, and bun fails the test if it stays unhandled across user-event's waits.
    rotateTlsResult.catch(() => null)

    await user.click(screen.getByLabelText('Rotate TLS on server1'))

    await waitFor(() => {
      expect(toasts.some((t) => t.message === 'Failed to rotate the TLS certificate')).toBe(true)
    })
  })
})

describe('DockerHostsCard health check toasts', () => {
  it('maps an unhealthy result to its code copy', async () => {
    const user = setupUser()
    healthCheckResult = Promise.resolve({
      hostId: 1,
      healthy: false,
      code: 'awaiting-enrollment',
      message: 'The agent is serving plain HTTP awaiting TLS enrollment, so the manager cannot verify it over https.',
    })
    renderCard()
    await screen.findByText('server1')

    await user.click(screen.getByLabelText('Check server1'))

    await waitFor(() => {
      expect(toasts).toEqual([
        {
          message: 'The agent is serving plain HTTP because it holds no certificate yet. Enroll a certificate for this host, then check again.',
          severity: 'error',
        },
      ])
    })
  })
})

describe('DockerHostsCard health check role', () => {
  it('shows a viewer the health check disabled with the role reason, and neither a load nor a click runs it', async () => {
    seedSession('viewer')
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    const check = screen.getByLabelText('Check server1')
    expect(check.getAttribute('aria-disabled')).toBe('true')

    await user.click(check)
    expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY)
    expect(healthCheckCalls).toEqual([])
    expect(toasts).toEqual([])
  })

  it.each(['admin', 'operator'] as const)('lets an %s run the health check', async (role) => {
    seedSession(role)
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    await user.click(screen.getByLabelText('Check server1'))
    await waitFor(() => expect(healthCheckCalls).toEqual([1]))
  })
})

describe('DockerHostsCard admin-only actions', () => {
  const ADMIN_ONLY_ROW_ACTIONS = ['Update agent on server1', 'Edit server1', 'Remove server1', 'Agent keypair of server1', 'Rotate TLS on server1']

  it.each([
    ['operator', OPERATOR_DENIED_COPY],
    ['viewer', VIEWER_DENIED_COPY],
  ] as const)('disables Update agent, Edit, Remove, Keypair, Rotate TLS and Add Docker host for the %s role with its reason, and clicking them opens and sends nothing', async (role, copy) => {
    seedSession(role)
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    const controls = [...ADMIN_ONLY_ROW_ACTIONS.map((label) => screen.getByLabelText(label)), screen.getByRole('button', { name: ADD_DOCKER_HOST })]
    for (const control of controls) {
      expect(control.getAttribute('aria-disabled')).toBe('true')
      expect(roleReasonOf(control)).toBe(copy)
      fireEvent.click(control)
    }

    await user.hover(screen.getByLabelText('Edit server1'))
    expect(await findOpenTooltip()).toBe(copy)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(updateHostCalls).toEqual([])
    expect(removeHostCalls).toEqual([])
    expect(keypairCalls).toEqual([])
    expect(rotateTlsCalls).toEqual([])
    expect(createPendingHostCalls).toEqual([])
  })

  it('lets an admin use Edit, Remove, Keypair, Rotate TLS and Add Docker host', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    for (const label of ADMIN_ONLY_ROW_ACTIONS) {
      expect(screen.getByLabelText(label).getAttribute('aria-disabled')).toBeNull()
    }

    await user.click(screen.getByLabelText('Edit server1'))
    expect(await screen.findByText('Edit Host')).toBeDefined()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByLabelText('Remove server1'))
    expect(await screen.findByText('Remove Host')).toBeDefined()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByLabelText('Agent keypair of server1'))
    await waitFor(() => expect(keypairCalls).toEqual([{ op: 'view', hostId: 1 }]))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByLabelText('Rotate TLS on server1'))
    await waitFor(() => expect(rotateTlsCalls.map((call) => call.data.hostId)).toEqual([1]))

    await user.click(screen.getByRole('button', { name: ADD_DOCKER_HOST }))
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(createPendingHostCalls).toEqual([{ name: 'newhost' }]))
  })
})

describe('DockerHostsCard row actions', () => {
  const rotateButton = () => screen.getByLabelText<HTMLButtonElement>('Rotate TLS on server1')

  it('lists every host', async () => {
    hostsRows = [makeHost({ id: 1, name: 'server1' }), makeHost({ id: 2, name: 'server2' })]
    renderCard()
    await screen.findByText('server2')
    expect(screen.getByText('server1')).toBeDefined()
  })

  describe('health check toasts', () => {
    it('reports a healthy host with its version', async () => {
      const user = setupUser()
      healthCheckResult = Promise.resolve({ hostId: 1, healthy: true, version: '1.2.3' })
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Check server1'))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Host is healthy (v1.2.3)', severity: 'success' }])
      })
    })

    it('reports a healthy host without a version', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Check server1'))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Host is healthy', severity: 'success' }])
      })
    })

    it('shows the error message when the check itself fails', async () => {
      const user = setupUser()
      healthCheckResult = Promise.reject(new Error('socket hang up'))
      healthCheckResult.catch(() => null)
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Check server1'))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'socket hang up', severity: 'error' }])
      })
      expect(screen.getByLabelText<HTMLButtonElement>('Check server1').disabled).toBe(false)
    })

    it('falls back to a plain message when the check fails without an Error', async () => {
      const user = setupUser()
      healthCheckResult = rejectWith('boom')
      healthCheckResult.catch(() => null)
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Check server1'))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Health check failed', severity: 'error' }])
      })
    })
  })

  describe('rotate TLS', () => {
    it('shows the row as rotating until the rotation succeeds', async () => {
      const user = setupUser()
      let resolveRotate!: (result: RotateTlsResult) => void
      rotateTlsGate = new Promise<RotateTlsResult>((res) => { resolveRotate = res })
      renderCard()
      await screen.findByText('server1')
      await user.click(rotateButton())
      await waitFor(() => expect(rotateButton().disabled).toBe(true))
      resolveRotate({ ok: true, hostId: 1, agentUrl: 'https://server1:9090' })
      await waitFor(() => expect(rotateButton().disabled).toBe(false))
    })

    it('clears the rotating state and shows the error when the rotation throws', async () => {
      const user = setupUser()
      let rejectRotate!: (reason: unknown) => void
      rotateTlsGate = new Promise<RotateTlsResult>((_res, rej) => { rejectRotate = rej })
      rotateTlsGate.catch(() => null)
      renderCard()
      await screen.findByText('server1')
      await user.click(rotateButton())
      await waitFor(() => expect(rotateButton().disabled).toBe(true))
      rejectRotate(new Error('Session expired'))
      await waitFor(() => expect(rotateButton().disabled).toBe(false))
      expect(toasts).toEqual([{ message: 'Session expired', severity: 'error' }])
    })

    it('clears the rotating state and offers a retry when the agent could not be reached', async () => {
      const user = setupUser()
      rotateTlsResult = Promise.resolve({ ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' })
      renderCard()
      await screen.findByText('server1')
      await user.click(rotateButton())
      await waitFor(() => {
        expect(toasts).toEqual([
          {
            message:
              "The agent could not be reached. Check that its container is running and listening on the URL stored for this host, then retry. An agent that already enrolled and restarted serving HTTPS only looks the same from here. Use Rotate TLS on this host's row to try again.",
            severity: 'error',
          },
        ])
      })
      expect(rotateButton().disabled).toBe(false)
    })

    it('does not offer a retry when running the rotation again cannot help', async () => {
      const user = setupUser()
      rotateTlsResult = Promise.resolve({ ok: false, code: 'pin_missing', message: 'no pin' })
      renderCard()
      await screen.findByText('server1')
      await user.click(rotateButton())
      await waitFor(() => {
        expect(toasts).toEqual([
          {
            message: tlsFailureGuidance('pin_missing', 'no pin').message,
            severity: 'error',
          },
        ])
      })
    })
  })

  describe('remove and update toasts', () => {
    async function confirmRemoval(user: TestUser) {
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
    }

    it('removes the host and confirms it', async () => {
      const user = setupUser()
      await confirmRemoval(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Host removed', severity: 'success' }])
      })
      expect(removeHostData).toEqual([{ hostId: 1 }])
      await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))
    })

    describe('when the removal fails', () => {
      let errorSpy: ReturnType<typeof spyOn>

      beforeEach(() => {
        errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
      })

      it('shows its own copy, not the server text, and logs the error', async () => {
        const user = setupUser()
        removeHostError = new Error('Host is still referenced by a deploy')
        await confirmRemoval(user)
        await waitFor(() => {
          expect(toasts).toEqual([{ message: HOST_REMOVE_FAILED_MESSAGE, severity: 'error' }])
        })
        expect(errorSpy).toHaveBeenCalledWith(removeHostError)
      })

      it('reads an untagged error with the not-found text as a failure, since only the code says the host is gone', async () => {
        const user = setupUser()
        removeHostError = new Error('Host with id 1 not found')
        await confirmRemoval(user)
        await waitFor(() => {
          expect(toasts).toEqual([{ message: HOST_REMOVE_FAILED_MESSAGE, severity: 'error' }])
        })
      })

      it('says the dashboard is unreachable when the request never reached it', async () => {
        const user = setupUser()
        removeHostError = new TypeError('Failed to fetch')
        await confirmRemoval(user)
        await waitFor(() => {
          expect(toasts).toEqual([{ message: DASHBOARD_UNREACHABLE_MESSAGE, severity: 'error' }])
        })
      })

      it('falls back to its own copy when the removal fails without an Error', async () => {
        const user = setupUser()
        removeHostError = 'boom'
        await confirmRemoval(user)
        await waitFor(() => {
          expect(toasts).toEqual([{ message: HOST_REMOVE_FAILED_MESSAGE, severity: 'error' }])
        })
      })
    })

    it('drops a host that was already removed elsewhere and confirms it', async () => {
      const user = setupUser()
      removeHostError = new TaggedServerError('host_not_found', 'reworded by the server')
      renderCard()
      await screen.findByText('server1')
      const invalidate = spyOn(lastQueryClient!, 'invalidateQueries')
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Host removed', severity: 'success' }])
      })
      expect(invalidate).toHaveBeenCalledWith({ queryKey: inventoryKey() })
    })

    async function saveEdit(user: TestUser) {
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Edit server1'))
      await user.clear(screen.getByLabelText('Edit Agent URL'))
      await user.type(screen.getByLabelText('Edit Agent URL'), 'http://10.0.0.9:9090')
      await user.click(screen.getByRole('button', { name: 'Save' }))
    }

    it('saves the edited URL and confirms it', async () => {
      const user = setupUser()
      await saveEdit(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Host updated', severity: 'success' }])
      })
      expect(updateHostCalls).toEqual([{ hostId: 1, agentUrl: 'http://10.0.0.9:9090' }])
    })

    it('words a failed update for the user, without the server text', async () => {
      const user = setupUser()
      updateHostError = new Error('Agent URL is not reachable')
      await saveEdit(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'The host could not be updated. Try again.', severity: 'error' }])
      })
    })

    it('puts an Agent URL the server refused under the field and focuses it, instead of a toast', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        const user = setupUser()
        updateHostError = new TaggedServerError('invalid_input', 'The value for "agentUrl" was not accepted. Check it and try again.', 'agentUrl')
        await saveEdit(user)
        const message = await screen.findByText('The value for "Agent URL" was not accepted. Check it and try again.')
        expect(message.closest('[data-slot="field"]')).not.toBeNull()
        expect(toasts).toEqual([])
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Edit Agent URL')))
      } finally {
        errorSpy.mockRestore()
      }
    })

    it('falls back to a plain message when the update fails without an Error', async () => {
      const user = setupUser()
      updateHostError = 'boom'
      await saveEdit(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'The host could not be updated. Try again.', severity: 'error' }])
      })
    })

    it('closes the edit dialog after the update succeeds', async () => {
      const user = setupUser()
      await saveEdit(user)
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      expect(toasts).toEqual([{ message: 'Host updated', severity: 'success' }])
      expect(updateHostCalls).toHaveLength(1)
    })

    it('keeps the edit dialog open with the edited URL when the update fails, and a retry saves again', async () => {
      const user = setupUser()
      updateHostError = new Error('Agent URL is not reachable')
      await saveEdit(user)
      await waitFor(() => expect(toasts).toHaveLength(1))
      expect(screen.getAllByRole('dialog')).toHaveLength(1)
      expect(screen.getByLabelText<HTMLInputElement>('Edit Agent URL').value).toBe('http://10.0.0.9:9090')
      await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false))
      updateHostError = null
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      expect(updateHostCalls).toEqual([
        { hostId: 1, agentUrl: 'http://10.0.0.9:9090' },
        { hostId: 1, agentUrl: 'http://10.0.0.9:9090' },
      ])
    })

    it('sends one update when Save is double-clicked', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Edit server1'))
      await user.dblClick(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      expect(updateHostCalls).toHaveLength(1)
      expect(toasts).toEqual([{ message: 'Host updated', severity: 'success' }])
    })

    it('reopens with the saved URL while the list refetch is still pending', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('server1')
      listHostsGate = new Promise<HostListItem[]>(() => undefined)
      await user.click(screen.getByLabelText('Edit server1'))
      await user.clear(screen.getByLabelText('Edit Agent URL'))
      await user.type(screen.getByLabelText('Edit Agent URL'), 'http://10.0.0.9:9090')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.getByLabelText<HTMLInputElement>('Edit Agent URL').value).toBe('http://10.0.0.9:9090')
    })

    it('reopens with the saved URL after a list fetch that started before the save resolves with the old rows', async () => {
      notifyManager.setScheduler(queueMicrotask)
      try {
        const user = setupUser()
        renderCard()
        await screen.findByText('server1')
        let releaseStaleRows: () => void = () => undefined
        const staleRows = hostsRows
        listHostsQueue.push(new Promise<HostListItem[]>((res) => { releaseStaleRows = () => res(staleRows) }))
        listHostsGate = new Promise<HostListItem[]>(() => undefined)
        void lastQueryClient!.invalidateQueries({ queryKey: inventoryKey() })
        await waitFor(() => expect(listHostsQueue).toHaveLength(0))
        await user.click(screen.getByLabelText('Edit server1'))
        await user.clear(screen.getByLabelText('Edit Agent URL'))
        await user.type(screen.getByLabelText('Edit Agent URL'), 'http://10.0.0.9:9090')
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
        await act(() => Promise.resolve(releaseStaleRows()))
        await user.click(screen.getByLabelText('Edit server1'))
        expect(screen.getByLabelText<HTMLInputElement>('Edit Agent URL').value).toBe('http://10.0.0.9:9090')
      } finally {
        notifyManager.setScheduler((cb) => setTimeout(cb, 0))
      }
    })

    it('ignores Escape while the update is pending and still shows the failure toast when it fails', async () => {
      const user = setupUser()
      let rejectUpdate: (reason: Error) => void = () => undefined
      updateHostGate = new Promise<HostListItem>((_res, rej) => { rejectUpdate = rej })
      updateHostGate.catch(() => null)
      await saveEdit(user)
      await user.keyboard('{Escape}')
      expect(screen.getAllByRole('dialog')).toHaveLength(1)

      await act(() => Promise.resolve(rejectUpdate(new Error('Agent URL is not reachable'))))
      await waitFor(() => expect(toasts).toEqual([{ message: 'The host could not be updated. Try again.', severity: 'error' }]))
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Edit Agent URL').disabled).toBe(false))
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))

      updateHostGate = null
      await user.click(screen.getByLabelText('Edit server1'))
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      expect(updateHostCalls).toHaveLength(2)
      expect(toasts).toEqual([
        { message: 'The host could not be updated. Try again.', severity: 'error' },
        { message: 'Host updated', severity: 'success' },
      ])
    })

    it('ignores Escape while the update is pending and closes the dialog once it succeeds', async () => {
      const user = setupUser()
      let resolveUpdate: (host: HostListItem) => void = () => undefined
      updateHostGate = new Promise<HostListItem>((res) => { resolveUpdate = res })
      await saveEdit(user)
      await user.keyboard('{Escape}')
      expect(screen.getAllByRole('dialog')).toHaveLength(1)

      await act(() => Promise.resolve(resolveUpdate(makeHost())))

      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      expect(toasts).toEqual([{ message: 'Host updated', severity: 'success' }])
    })
  })

  it('acts on the clicked host when several are listed', async () => {
    const user = setupUser()
    hostsRows = [makeHost({ id: 1, name: 'server1' }), makeHost({ id: 2, name: 'server2' })]
    renderCard()
    await screen.findByText('server2')

    await user.click(screen.getByLabelText('Check server2'))
    await waitFor(() => expect(healthCheckCalls).toEqual([2]))

    await user.click(screen.getByLabelText('Rotate TLS on server2'))
    await waitFor(() => expect(rotateTlsCalls).toEqual([{ data: { hostId: 2 } }]))

    await user.click(screen.getByLabelText('Agent keypair of server2'))
    await user.click(await screen.findByRole('button', { name: 'Rotate keypair' }))
    await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
    await waitFor(() => expect(keypairCalls).toEqual([{ op: 'view', hostId: 2 }, { op: 'rotate', hostId: 2 }]))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))

    await user.click(screen.getByLabelText('Remove server2'))
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeHostData).toEqual([{ hostId: 2 }]))
    await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))

    await user.click(screen.getByLabelText('Edit server2'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateHostCalls).toEqual([{ hostId: 2, agentUrl: 'http://192.168.1.10:9090' }]))
  })

  describe('keypair dialog', () => {
    async function openKeypairDialog(user: TestUser) {
      renderCard()
      await screen.findByText('server1')
      await user.click(screen.getByLabelText('Agent keypair of server1'))
    }

    it('loads the key and shows it with the pinned fingerprint', async () => {
      const user = setupUser()
      await openKeypairDialog(user)
      await waitFor(() => {
        expect(screen.getByTestId('host-pubkey-display').textContent).toBe('{"kty":"OKP","x":"viewed-key"}')
      })
      expect(screen.getByTestId('host-fingerprint-display').textContent).toBe('AB:CD:EF')
      expect(keypairCalls).toEqual([{ op: 'view', hostId: 1 }])
    })

    it('shows the server message and no key when loading fails', async () => {
      const user = setupUser()
      keypairError = new Error('Keypair store unavailable')
      await openKeypairDialog(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Keypair store unavailable', severity: 'error' }])
      })
      expect(screen.getByText('No keypair is stored for this host yet.')).toBeDefined()
    })

    it('falls back to a plain message when loading fails without an Error', async () => {
      const user = setupUser()
      keypairError = 'boom'
      await openKeypairDialog(user)
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Failed to load keypair', severity: 'error' }])
      })
    })

    it('rotates the key after confirmation and warns that the agent must be updated', async () => {
      const user = setupUser()
      await openKeypairDialog(user)
      await user.click(await screen.findByRole('button', { name: 'Rotate keypair' }))
      await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
      await waitFor(() => {
        expect(toasts).toEqual([
          { message: 'Keypair rotated. Update AGENT_TRUSTED_PUBKEY on the agent and restart it.', severity: 'warning' },
        ])
      })
      expect(keypairCalls).toEqual([{ op: 'view', hostId: 1 }, { op: 'rotate', hostId: 1 }])
      await waitFor(() => {
        expect(screen.getByTestId('host-pubkey-display').textContent).toBe('{"kty":"OKP","x":"rotated-key"}')
      })
    })

    it('shows the server message when the rotation fails', async () => {
      const user = setupUser()
      await openKeypairDialog(user)
      await user.click(await screen.findByRole('button', { name: 'Rotate keypair' }))
      keypairError = new Error('Rotation refused')
      await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Rotation refused', severity: 'error' }])
      })
    })

    it('falls back to a plain message when the rotation fails without an Error', async () => {
      const user = setupUser()
      await openKeypairDialog(user)
      await user.click(await screen.findByRole('button', { name: 'Rotate keypair' }))
      keypairError = 'boom'
      await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
      await waitFor(() => {
        expect(toasts).toEqual([{ message: 'Failed to rotate keypair', severity: 'error' }])
      })
    })
  })

  describe('host list refresh', () => {
    it('shows the refreshed host after a health check', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('Agent v1.2.3')
      hostsRows = [makeHost({ agentVersion: '2.0.0' })]
      await user.click(screen.getByLabelText('Check server1'))
      await screen.findByText('Agent v2.0.0')
    })

    it('shows the refreshed host after a successful TLS rotation but does not reload after a failed one', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('Agent v1.2.3')
      const invalidate = spyOn(lastQueryClient!, 'invalidateQueries')
      rotateTlsResult = Promise.resolve({ ok: false, code: 'pin_missing', message: 'no pin' })
      await user.click(screen.getByLabelText('Rotate TLS on server1'))
      await waitFor(() => expect(toasts).toHaveLength(1))
      expect(invalidate).not.toHaveBeenCalled()
      hostsRows = [makeHost({ agentVersion: '2.0.0' })]
      rotateTlsResult = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://server1:9090' })
      await user.click(screen.getByLabelText('Rotate TLS on server1'))
      await screen.findByText('Agent v2.0.0')
    })

    it('shows the refreshed list after a removal', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('server1')
      hostsRows = [makeHost({ id: 2, name: 'server2' })]
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      await screen.findByText('server2')
      await waitFor(() => expect(screen.queryAllByText('server1').length).toBe(0))
    })

    it('shows the refreshed host after an update', async () => {
      const user = setupUser()
      renderCard()
      await screen.findByText('server1')
      hostsRows = [makeHost({ name: 'renamed' })]
      await user.click(screen.getByLabelText('Edit server1'))
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText('renamed')
    })
  })
})

describe('DockerHostsCard host updates across card instances', () => {
  const firstUrl = 'http://10.0.0.9:9090'
  const secondUrl = 'http://10.0.0.10:9090'

  async function saveFrom(user: TestUser, card: HTMLElement, agentUrl: string) {
    await user.click(await within(card).findByLabelText('Edit server1'))
    const dialog = screen.getByRole('button', { name: 'Save' }).closest<HTMLElement>('[role="dialog"]')!
    await user.clear(within(dialog).getByLabelText('Edit Agent URL'))
    await user.type(within(dialog).getByLabelText('Edit Agent URL'), agentUrl)
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    return dialog
  }

  function gateUpdate() {
    let settle: (outcome: { ok: true } | { ok: false; error: Error }) => void = () => undefined
    updateHostGate = new Promise<HostListItem>((res, rej) => {
      settle = (outcome) => {
        updateHostGate = null
        if (outcome.ok) res(makeHost({ agentUrl: firstUrl }))
        else rej(outcome.error)
      }
    })
    updateHostGate.catch(() => null)
    return (outcome: { ok: true } | { ok: false; error: Error }) => act(() => Promise.resolve(settle(outcome)))
  }

  async function expectSecondQueued(queryClient: QueryClient) {
    await waitFor(() => {
      const second = queryClient.getMutationCache().getAll().at(1)
      expect(second?.state.isPaused === true || updateHostCalls.length > 1).toBe(true)
    })
    expect(updateHostCalls).toEqual([{ hostId: 1, agentUrl: firstUrl }])
  }

  function silenceTwoModalReport() {
    const spy = spyOn(console, 'error').mockImplementation(() => undefined)
    return () => {
      const reports = spy.mock.calls.filter(([message]) => !(message instanceof Error))
      for (const [message] of reports) expect(String(message)).toStartWith('Two modals are open at once')
      spy.mockRestore()
    }
  }

  it('holds a second card\'s save of the same host until the first card\'s update succeeds, then sends it', async () => {
    const restoreConsole = silenceTwoModalReport()
    try {
      const user = setupUser()
      const queryClient = newQueryClient()
      const settleFirst = gateUpdate()
      const first = mountCard(queryClient)
      const second = mountCard(queryClient)

      const firstDialog = await saveFrom(user, first.container, firstUrl)
      const secondDialog = await saveFrom(user, second.container, secondUrl)
      await expectSecondQueued(queryClient)

      await settleFirst({ ok: true })
      await waitFor(() => expect(updateHostCalls).toEqual([
        { hostId: 1, agentUrl: firstUrl },
        { hostId: 1, agentUrl: secondUrl },
      ]))
      await waitFor(() => {
        expect(firstDialog.isConnected).toBe(false)
        expect(secondDialog.isConnected).toBe(false)
      })
      expect(toasts).toEqual([
        { message: 'Host updated', severity: 'success' },
        { message: 'Host updated', severity: 'success' },
      ])
    } finally {
      restoreConsole()
    }
  })

  it('sends the second card\'s held save after the first card\'s update fails, and keeps the failed dialog open', async () => {
    const restoreConsole = silenceTwoModalReport()
    try {
      const user = setupUser()
      const queryClient = newQueryClient()
      const settleFirst = gateUpdate()
      const first = mountCard(queryClient)
      const second = mountCard(queryClient)

      const firstDialog = await saveFrom(user, first.container, firstUrl)
      const secondDialog = await saveFrom(user, second.container, secondUrl)
      await expectSecondQueued(queryClient)

      await settleFirst({ ok: false, error: new Error('Agent URL is not reachable') })
      await waitFor(() => expect(updateHostCalls).toEqual([
        { hostId: 1, agentUrl: firstUrl },
        { hostId: 1, agentUrl: secondUrl },
      ]))
      await waitFor(() => expect(secondDialog.isConnected).toBe(false))
      expect(firstDialog.isConnected).toBe(true)
      expect(within(firstDialog).getByLabelText<HTMLInputElement>('Edit Agent URL').value).toBe(firstUrl)
      expect(toasts).toEqual([
        { message: 'The host could not be updated. Try again.', severity: 'error' },
        { message: 'Host updated', severity: 'success' },
      ])
    } finally {
      restoreConsole()
    }
  })

  it('holds a save from a newly mounted card until the update the unmounted card started settles', async () => {
    const user = setupUser()
    const queryClient = newQueryClient()
    const settleFirst = gateUpdate()
    const first = mountCard(queryClient)
    await saveFrom(user, first.container, firstUrl)
    first.unmount()

    const second = mountCard(queryClient)
    const secondDialog = await saveFrom(user, second.container, secondUrl)
    await expectSecondQueued(queryClient)
    await user.keyboard('{Escape}')
    expect(secondDialog.isConnected).toBe(true)

    await settleFirst({ ok: true })
    await waitFor(() => expect(updateHostCalls).toEqual([
      { hostId: 1, agentUrl: firstUrl },
      { hostId: 1, agentUrl: secondUrl },
    ]))
    await waitFor(() => expect(secondDialog.isConnected).toBe(false))
    expect(toasts).toEqual([
      { message: 'Host updated', severity: 'success' },
      { message: 'Host updated', severity: 'success' },
    ])
  })
})

describe('DockerHostsCard add-host flow', () => {
  // The Compose step's Next is disabled until the pending host (and its keypair)
  // exists, so navigation must wait for the creation to settle before advancing.
  async function waitForPendingHost() {
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
    })
    // The create's onSuccess invalidates the hosts list. Wait for that refetch so
    // live-status checks read the pending row, not the pre-create snapshot.
    await act(async () => {
      await lastQueryClient!.refetchQueries({ queryKey: inventoryKey() })
    })
  }

  // Simulates the worker sweep flipping the row to enrolled after the create response.
  async function flipHostToHealthy() {
    hostsRows = [makeHost({ status: 'healthy' })]
    await act(async () => {
      await lastQueryClient!.refetchQueries({ queryKey: inventoryKey() })
    })
    // The flipped row renders its Rotate TLS action once the refetch reaches the card;
    // waitFor it so the click below acts on the flipped row, not a queued render.
    await waitFor(() => {
      expect(screen.getByLabelText('Rotate TLS on server1')).toBeDefined()
    })
  }

  async function navigateToVerify(user: TestUser) {
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(screen.getByTestId('step-verify')).toBeDefined())
    expect(createPendingHostCalls).toEqual([{ name: 'newhost' }])
  }

  it('references the created host key in the compose when entering the Compose step', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(screen.getByTestId('step-compose').textContent).toContain('AGENT_TRUSTED_PUBKEY: ${AGENT_TRUSTED_PUBKEY}')
    })
    expect(createPendingHostCalls).toEqual([{ name: 'newhost' }])
  })

  it('puts a host name the server says is taken under the name field, without the server text', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      createPendingHostResult = Promise.reject(new TaggedServerError('name_taken', 'A host named "server1" already exists. Choose another name.', 'name'))
      createPendingHostResult.catch(() => null)
      const user = setupUser()
      await renderWizard(user)
      await user.type(screen.getByLabelText('Host Name'), 'server1')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitFor(() => expect(screen.getByTestId('step-host-name')).toBeDefined())
      expect(screen.getByText('A host with this name already exists. Choose another name.').getAttribute('role')).toBe('alert')
      expect(screen.queryByText(/A host named "server1"/)).toBeNull()
      expect(screen.getByLabelText('Host Name').getAttribute('aria-invalid')).toBe('true')
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('puts the field the server input check refused under that field on the first step, by its label', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      createPendingHostResult = Promise.reject(new TaggedServerError('invalid_input', 'The value for "name" was not accepted. Check it and try again.', 'name'))
      createPendingHostResult.catch(() => null)
      const user = setupUser()
      await renderWizard(user)
      await user.type(screen.getByLabelText('Host Name'), 'newhost')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect((await screen.findByText('The value for "Host name" was not accepted. Check it and try again.')).closest('[data-testid="step-host-name"]')).not.toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('resumes the host this wizard created when the same name is sent again', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'server1')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(createPendingHostResumeIds).toHaveLength(2))
    expect(createPendingHostResumeIds[0]).toBeUndefined()
    expect(createPendingHostResumeIds[1]).toBe(1)
  })

  it('creates the host and bakes AGENT_HOST_NAME into the compose under the same trimmed name', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), '  padded-host  ')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(createPendingHostCalls).toEqual([{ name: 'padded-host' }]))
    expect(screen.getByTestId('step-compose').textContent).toMatch(/AGENT_HOST_NAME: padded-host$/m)
  })

  it('provisions TLS against the candidate URL in one call and leaves the row untouched on failure', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    // The Verify button enables once the pending host exists and a URL is entered.
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))

    await waitFor(() => {
      expect(rotateTlsCalls).toEqual([
        { data: { hostId: 1, agentUrl: 'http://10.1.1.99:9090', acceptPlaintextEnrollment: false } },
      ])
    })
    expect(updateHostCalls).toEqual([])
    expect(toasts).toEqual([{ message: 'Host verified. The agent is served over https://server1:9090.', severity: 'success' }])
  })

  it('a failed verify leaves the stored URL alone', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    rotateTlsResult = Promise.resolve({ ok: false, code: 'agent_unreachable', message: 'the agent could not be reached to create its certificate' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByTestId('rerun-provisioning')).toBeDefined()
    })
    expect(updateHostCalls).toEqual([])
  })

  it('cancel stops waiting, re-enables the form, and discards the late result', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    let resolveRotate!: (result: RotateTlsResult) => void
    rotateTlsGate = new Promise<RotateTlsResult>((res) => { resolveRotate = res })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))

    // In-flight: loading state, cancel action, everything disabled.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Verifying/ })).toBeDefined()
    })
    const cancelBtn = screen.getByTestId('cancel-provisioning')
    expect(cancelBtn).toBeDefined()
    expect(screen.getByRole('button', { name: 'Reset' }).hasAttribute('disabled')).toBe(true)

    await user.click(cancelBtn)
    // Back to idle: the Verify button is enabled again, no error is shown.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    expect(screen.queryByTestId('cancel-provisioning')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    // A late server-side failure after cancel must not resurface as an error.
    resolveRotate({ ok: false, code: 'agent_unreachable', message: 'late failure after cancel' })
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('maps an Unauthorized enrollment rejection to key-mismatch guidance', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    rotateTlsResult = Promise.resolve({ ok: false, code: 'signature_invalid', message: 'the agent rejected the certificate request (Unauthorized)' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByText(/does not match this host/)).toBeDefined()
    })
    expect(screen.getByTestId('rerun-provisioning')).toBeDefined()
  })

  it('shows the provisioning error with a re-run action when provisioning fails', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    rotateTlsResult = Promise.resolve({ ok: false, code: 'poll_timeout', message: 'the agent did not serve the new certificate in time (connection refused)' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))

    await waitFor(() => {
      expect(screen.getByTestId('rerun-provisioning')).toBeDefined()
    })
    expect(screen.getByText(/did not serve the new certificate over HTTPS in time/)).toBeDefined()
  })

  it('shows unrecognized provisioning failures with a re-run hint appended', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
    rotateTlsResult = Promise.resolve({ ok: false, code: 'unexpected_agent_response', message: 'the agent answered with something unrecognised' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByText(/Use Re-run provisioning below\./)).toBeDefined()
    })
  })

  it('drops the stale pending host and creates a new one when the name changes', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host Name'))
    await user.type(screen.getByLabelText('Host Name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    expect(removeHostCalls).toEqual([1])
  })

  it('Reset treats a no-longer-pending rejection as a silent success and clears the wizard', async () => {
    const user = setupUser()
    // Stale-cache simulation: the list still serves the row as pending, but the
    // server flips it between the snapshot and the removal, so removeHost rejects.
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = new TaggedServerError('host_not_pending', 'reworded by the server')
    const invalidate = spyOn(lastQueryClient!, 'invalidateQueries')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: inventoryKey() })
    })
    expect(screen.queryAllByTestId('step-compose').length).toBe(0)
    expect(removeHostCalls).toEqual([1])
    expect(removeHostData).toEqual([{ hostId: 1, expectStatus: 'pending' }])
    expect(toasts).toEqual([])
  })

  it('Reset reads an untagged error with the no-longer-pending text as a failure, since only the code makes it a no-op', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await renderWizard(user)
      await user.type(screen.getByLabelText('Host Name'), 'newhost')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      removeHostError = new Error('Host server1 is no longer pending')
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      await waitFor(() => {
        expect(toasts).toEqual([
          { message: 'The pending host "server1" could not be removed. Remove it from the host list.', severity: 'warning' },
        ])
      })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('a rename treats a no-longer-pending stale record as gone and still creates the renamed one', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    removeHostError = new TaggedServerError('host_not_pending', 'reworded by the server')
    await user.clear(screen.getByLabelText('Host Name'))
    await user.type(screen.getByLabelText('Host Name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    expect(removeHostCalls).toEqual([1])
    expect(removeHostData).toEqual([{ hostId: 1, expectStatus: 'pending' }])
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
    })
    expect(screen.getByTestId('step-compose')).toBeDefined()
    expect(screen.queryAllByRole('alert').length).toBe(0)
    expect(toasts).toEqual([])
  })

  it('treats a discard whose pending row was already removed elsewhere as a silent success', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = new TaggedServerError('host_not_found', 'reworded by the server')
    const invalidate = spyOn(lastQueryClient!, 'invalidateQueries')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(invalidate).toHaveBeenCalledWith({ queryKey: inventoryKey() })
    })
    expect(toasts).toEqual([])
  })

  it('treats a stale pending host removed elsewhere as gone and still creates the renamed one', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    removeHostError = new TaggedServerError('host_not_found', 'reworded by the server')
    await user.clear(screen.getByLabelText('Host Name'))
    await user.type(screen.getByLabelText('Host Name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
    })
    expect(screen.getByTestId('step-compose')).toBeDefined()
    expect(screen.queryAllByRole('alert').length).toBe(0)
    expect(toasts).toEqual([])
  })

  it('keeps the renamed host and tells the operator when the stale removal fails', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      createPendingHostResult = Promise.resolve({
        host: makeHost({ name: 'host-a', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-a-key' },
      })
      await renderWizard(user)
      await user.type(screen.getByLabelText('Host Name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      removeHostError = new Error('remove failed: connection reset by peer')
      createPendingHostResult = Promise.resolve({
        host: makeHost({ id: 2, name: 'host-b', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-b-key' },
      })
      await user.clear(screen.getByLabelText('Host Name'))
      await user.type(screen.getByLabelText('Host Name'), 'host-b')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
      })
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
      expect(removeHostCalls).toEqual([1])
      expect(toasts).toEqual([
        { message: 'The old pending host "host-a" could not be removed. Remove it from the host list.', severity: 'warning' },
      ])
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitFor(() => {
        expect(screen.getByTestId('step-env').textContent).toContain('host-b-key')
      })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('keeps the original pending host when the server refuses the new name', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      createPendingHostResult = Promise.resolve({
        host: makeHost({ name: 'host-a', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-a-key' },
      })
      await renderWizard(user)
      await user.type(screen.getByLabelText('Host Name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      createPendingHostResult = Promise.reject(new TaggedServerError('name_taken', 'A host named "host-b" already exists.', 'name'))
      createPendingHostResult.catch(() => null)
      await user.clear(screen.getByLabelText('Host Name'))
      await user.type(screen.getByLabelText('Host Name'), 'host-b')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(await screen.findByText('A host with this name already exists. Choose another name.')).toBeDefined()
      expect(removeHostCalls).toEqual([])

      createPendingHostResult = Promise.resolve({
        host: makeHost({ name: 'host-a', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-a-key' },
      })
      await user.clear(screen.getByLabelText('Host Name'))
      await user.type(screen.getByLabelText('Host Name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      expect(createPendingHostResumeIds).toEqual([undefined, undefined, 1])
      expect(removeHostCalls).toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('Reset removes the wizard-created pending host', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(removeHostCalls).toEqual([1])
  })

  it('Reset does not remove an enrolled host returned by get-or-create', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.resolve({
      host: makeHost({ status: 'healthy' }),
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    })
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    expect(removeHostCalls).toEqual([])
  })

  it('a server-side status flip keeps a rename from deleting the enrolled host', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    // The worker sweep enrolled the host after the create response: the list now
    // shows healthy while the wizard still holds a pending snapshot.
    await flipHostToHealthy()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host Name'))
    await user.type(screen.getByLabelText('Host Name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    expect(removeHostCalls).toEqual([])
  })

  it('a server-side status flip keeps Reset from deleting the enrolled host', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await flipHostToHealthy()
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await act(async () => {})
    expect(removeHostCalls).toEqual([])
  })

  it('a rename clears the previous host\'s provisioning error from the Verify step', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    rotateTlsResult = Promise.resolve({ ok: false, code: 'signature_invalid', message: 'the agent rejected the certificate request (Unauthorized)' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByText(/does not match this host/)).toBeDefined()
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host Name'))
    await user.type(screen.getByLabelText('Host Name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(screen.getByTestId('step-verify')).toBeDefined()
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
  async function startVerify(user: TestUser) {
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
    })
  }

  it('puts an agent address the server refused under the agent host field, in the field\'s own words', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      rotateTlsResult = Promise.reject(new TaggedServerError('invalid_input', 'The value for "agentUrl" was not accepted. Check it and try again.', 'agentUrl'))
      rotateTlsResult.catch(() => null)
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      const message = await screen.findByText('The value for "Agent host or IP" was not accepted. Check it and try again.')
      expect(message.closest('[data-slot="field"]')).not.toBeNull()
      expect(screen.getByLabelText('Agent host or IP').getAttribute('aria-invalid')).toBe('true')
      expect(screen.queryByText(/"agentUrl"/)).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('puts a refused verify with no field in the step alert, without the server text', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      rotateTlsResult = Promise.reject(new TaggedServerError('invalid_input', 'The value for "hostId" was not accepted. Check it and try again.', null))
      rotateTlsResult.catch(() => null)
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      const message = await screen.findByText('One of the values was not accepted. Check what you entered and try again.')
      expect(message.closest('[data-slot="alert"]')).not.toBeNull()
      expect(screen.queryByText(/"hostId"/)).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('asks for confirmation before enrolling over plain HTTP, then sends the consent and closes once it succeeds', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsResult = Promise.resolve({ ok: false, code: 'plaintext_confirmation_required', message: 'plain http' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByText(/the certificate it presents would be accepted on first use/)).toBeDefined()
    })

    rotateTlsResult = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://10.1.1.99:9090', enrolledOverPlainHttp: true })
    await user.click(screen.getByTestId('rerun-provisioning'))
    await waitFor(() => {
      expect(toasts).toHaveLength(1)
    })
    expect(toasts[0]).toEqual({
      message:
        'Host verified. The agent is served over https://10.1.1.99:9090. It had no certificate, so the new one was accepted on first use over plain HTTP. Compare the fingerprint in this host\'s keypair dialog with the one the agent prints at startup (docker logs hlm-agent).',
      severity: 'warning',
    })
    expect(rotateTlsCalls.map((c) => c.data.acceptPlaintextEnrollment)).toEqual([false, true])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows the refreshed hosts after a successful verification but does not reload after a failed one', async () => {
    const user = setupUser()
    await startVerify(user)
    const invalidate = spyOn(lastQueryClient!, 'invalidateQueries')
    rotateTlsResult = Promise.resolve({ ok: false, code: 'poll_timeout', message: 'timed out' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(screen.getByTestId('rerun-provisioning')).toBeDefined())
    expect(invalidate).not.toHaveBeenCalled()
    hostsRows = [makeHost({ agentVersion: '2.0.0', status: 'healthy' })]
    rotateTlsResult = Promise.resolve({ ok: true, hostId: 1, agentUrl: 'https://10.1.1.99:9090' })
    await user.click(screen.getByTestId('rerun-provisioning'))
    await screen.findByText('Agent v2.0.0')
  })

  it('verifies the host the wizard created, not a fixed id', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.resolve({
      host: makeHost({ id: 5, status: 'pending' }),
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    })
    hostsRows = [makeHost({ id: 5, status: 'pending' })]
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(rotateTlsCalls).toEqual([
        { data: { hostId: 5, agentUrl: 'http://10.1.1.99:9090', acceptPlaintextEnrollment: false } },
      ])
    })
  })

  it('cancelling while a re-run is in flight clears the previous failure', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsResult = Promise.resolve({ ok: false, code: 'poll_timeout', message: 'timed out' })
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(screen.getByTestId('rerun-provisioning')).toBeDefined())

    rotateTlsGate = new Promise<RotateTlsResult>(() => undefined)
    await user.click(screen.getByTestId('rerun-provisioning'))
    await waitFor(() => expect(screen.getByTestId('cancel-provisioning')).toBeDefined())
    expect(screen.queryAllByRole('alert').length).toBe(0)

    await user.click(screen.getByTestId('cancel-provisioning'))
    await waitFor(() => expect(screen.queryAllByTestId('cancel-provisioning').length).toBe(0))
    expect(screen.queryAllByRole('alert').length).toBe(0)
    expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
  })

  it('drops an earlier verify failure when the next run is refused on the agent address', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      rotateTlsResult = Promise.resolve({ ok: false, code: 'agent_unreachable', message: 'unreachable' })
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      await waitFor(() => expect(screen.getByTestId('rerun-provisioning')).toBeDefined())

      rotateTlsResult = Promise.reject(new TaggedServerError('invalid_input', 'server copy', 'agentUrl'))
      rotateTlsResult.catch(() => null)
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      const message = await screen.findByText('The value for "Agent host or IP" was not accepted. Check it and try again.')
      expect(screen.getAllByRole('alert')).toEqual([message])
      expect(screen.queryByTestId('rerun-provisioning')).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Agent host or IP')))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('frees Verify Connection as soon as a run is cancelled, before the abandoned request settles', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsGate = new Promise<RotateTlsResult>(() => undefined)
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(screen.getByTestId('cancel-provisioning')).toBeDefined())
    await user.click(screen.getByTestId('cancel-provisioning'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false))
    rotateTlsGate = null
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(rotateTlsCalls).toHaveLength(2))
  })

  it('words a thrown provisioning failure for the user, without the server text', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsGate = Promise.reject(new Error('Session expired'))
    rotateTlsGate.catch(() => null)
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => {
      expect(screen.getByText('The connection to the agent could not be verified.')).toBeDefined()
    })
    expect(screen.queryByText('Session expired')).toBeNull()
    expect(screen.getByText('Use Re-run provisioning below.')).toBeDefined()
    expect(screen.queryByText(/Try again\./)).toBeNull()
  })

  it('discards a throw that arrives after the operator cancelled', async () => {
    const user = setupUser()
    await startVerify(user)
    let rejectRotate!: (reason: unknown) => void
    rotateTlsGate = new Promise<RotateTlsResult>((_res, rej) => { rejectRotate = rej })
    rotateTlsGate.catch(() => null)
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(screen.getByTestId('cancel-provisioning')).toBeDefined())
    await user.click(screen.getByTestId('cancel-provisioning'))
    await waitFor(() => expect(screen.queryAllByTestId('cancel-provisioning').length).toBe(0))

    rejectRotate(new Error('late throw after cancel'))
    await waitFor(() => expect(lastQueryClient!.isMutating()).toBe(0))
    expect(screen.queryAllByText('late throw after cancel').length).toBe(0)
    expect(screen.queryAllByRole('alert').length).toBe(0)
  })

  it('words a failed create for the user, without the server text', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.reject(new Error('Host name is already taken'))
    createPendingHostResult.catch(() => null)
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(screen.getByText('The host could not be added. Try again.')).toBeDefined()
    })
    expect(screen.queryByText('Host name is already taken')).toBeNull()
  })

  it('falls back to a plain message when creating the pending host fails without an Error', async () => {
    const user = setupUser()
    createPendingHostResult = rejectWith('boom')
    createPendingHostResult.catch(() => null)
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(screen.getByText('The host could not be added. Try again.')).toBeDefined()
    })
  })

  it('keeps the pending host when the name is unchanged after going back', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.resolve({
      host: makeHost({ name: 'host-a', status: 'pending' }),
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    })
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-a' }])
    })
    expect(removeHostCalls).toEqual([])
  })

  it('tells the operator in user words when the pending host could not be removed on Reset', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = new Error('database is locked')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(toasts).toEqual([{ message: 'The pending host "server1" could not be removed. Remove it from the host list.', severity: 'warning' }])
    })
    expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({ message: 'database is locked' }))
    errorSpy.mockRestore()
  })

  it('words a Reset whose removal the server refused as input the same way, not as a value the user entered', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = new TaggedServerError('invalid_input', 'server copy', 'hostId')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(toasts).toEqual([{ message: 'The pending host "server1" could not be removed. Remove it from the host list.', severity: 'warning' }])
    })
    errorSpy.mockRestore()
  })

  it('words a Reset that fails without an Error the same way', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = 'boom'
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(toasts).toEqual([{ message: 'The pending host "server1" could not be removed. Remove it from the host list.', severity: 'warning' }])
    })
  })

  it('still says the dashboard could not be reached when the Reset removal fails in the browser', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    removeHostError = new TypeError('Failed to fetch')
    await user.click(screen.getByRole('button', { name: 'Reset' }))
    await waitFor(() => {
      expect(toasts).toEqual([{ message: DASHBOARD_UNREACHABLE_MESSAGE, severity: 'warning' }])
    })
    errorSpy.mockRestore()
  })
})

describe('DockerHostsCard add dialog', () => {
  const halfSetUp = (overrides?: Partial<HostListItem>) =>
    makeHost({ id: 7, name: 'newhost', agentUrl: '', agentVersion: null, agentImage: null, agentImageTag: null, status: 'pending', ...overrides })

  const dialogGone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  async function createThroughDialog(user: TestUser) {
    createPendingHostResult = Promise.resolve({ host: halfSetUp(), publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'newhost-key' } })
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host Name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
  }

  it('lists a host the moment it is created, as Awaiting enrollment, while the dialog is still open', async () => {
    const user = setupUser()
    await createThroughDialog(user)
    const row = await screen.findByTestId('agent-row-newhost')
    expect(within(row).getByText('Awaiting enrollment')).toBeDefined()
    expect(screen.getByRole('dialog')).toBeDefined()
  })

  it('keeps the half-set-up host when the dialog is closed, and offers Finish setup on its row', async () => {
    const user = setupUser()
    await createThroughDialog(user)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await dialogGone()
    expect(removeHostCalls).toEqual([])
    const row = screen.getByTestId('agent-row-newhost')
    expect(within(row).getByText('Awaiting enrollment')).toBeDefined()
    expect(within(row).getByRole('button', { name: 'Finish setup of newhost' })).toBeDefined()
    expect(within(screen.getByTestId('agent-row-server1')).queryByRole('button', { name: /Finish setup/ })).toBeNull()
  })

  it('starts the next host from an empty first step, and does not replace the host left half set up', async () => {
    const user = setupUser()
    await createThroughDialog(user)
    await user.keyboard('{Escape}')
    await dialogGone()

    createPendingHostResult = Promise.resolve({ host: halfSetUp({ id: 8, name: 'other' }), publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'other-key' } })
    await user.click(screen.getByRole('button', { name: ADD_DOCKER_HOST }))
    expect(screen.getByLabelText<HTMLInputElement>('Host Name').value).toBe('')
    await user.type(screen.getByLabelText('Host Name'), 'other')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await screen.findByTestId('agent-row-other')
    expect(createPendingHostCalls).toEqual([{ name: 'newhost' }, { name: 'other' }])
    expect(createPendingHostResumeIds).toEqual([undefined, undefined])
    expect(removeHostCalls).toEqual([])
    expect(screen.getByTestId('agent-row-newhost')).toBeDefined()
  })

  describe('Finish setup', () => {
    beforeEach(() => {
      hostsRows = [makeHost(), halfSetUp()]
      createPendingHostResult = Promise.resolve({ host: halfSetUp(), publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'newhost-key' } })
    })

    async function finishSetup(user: TestUser) {
      renderCard()
      await user.click(await screen.findByRole('button', { name: 'Finish setup of newhost' }))
    }

    it('opens the dialog on the Compose File step with the key that host already has', async () => {
      const user = setupUser()
      await finishSetup(user)
      await waitFor(() => expect(screen.getByTestId('step-compose').textContent).toContain('AGENT_HOST_NAME: newhost'))
      expect(createPendingHostCalls).toEqual([{ name: 'newhost' }])
      expect(createPendingHostResumeIds).toEqual([7])
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-env').textContent).toContain('newhost-key')
      expect(removeHostCalls).toEqual([])
    })

    it('verifies that host and closes the dialog once the agent answers', async () => {
      const user = setupUser()
      await finishSetup(user)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
      rotateTlsResult = Promise.resolve({ ok: true, hostId: 7, agentUrl: 'https://10.1.1.99:9090' })
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      await dialogGone()
      expect(rotateTlsCalls).toEqual([{ data: { hostId: 7, agentUrl: 'http://10.1.1.99:9090', acceptPlaintextEnrollment: false } }])
      expect(toasts).toEqual([{ message: 'Host verified. The agent is served over https://10.1.1.99:9090.', severity: 'success' }])
    })

    it('discards that host when Reset is pressed', async () => {
      const user = setupUser()
      await finishSetup(user)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      await waitFor(() => expect(removeHostData).toEqual([{ hostId: 7, expectStatus: 'pending' }]))
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('closes the dialog and says so in a toast when the host could not be loaded, and leaves it in the list', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      try {
        createPendingHostResult = Promise.reject(new Error('Failed to generate agent keypair: disk full'))
        createPendingHostResult.catch(() => null)
        const user = setupUser()
        await finishSetup(user)
        await waitFor(() => expect(toasts).toEqual([{ message: HOST_CREATE_FAILED_MESSAGE, severity: 'error' }]))
        await dialogGone()
        expect(screen.getByRole('button', { name: 'Finish setup of newhost' })).toBeDefined()
        expect(removeHostCalls).toEqual([])
      } finally {
        errorSpy.mockRestore()
      }
    })
  })

  it('stays open on Escape and a click outside while a verification runs, and closes after Cancel', async () => {
    const user = setupUser()
    await createThroughDialog(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    rotateTlsGate = new Promise<RotateTlsResult>(() => undefined)
    await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
    await waitFor(() => expect(screen.getByTestId('cancel-provisioning')).toBeDefined())

    await user.keyboard('{Escape}')
    await user.click(document.querySelectorAll('[data-slot="dialog-backdrop"]')[0])
    expect(screen.getByTestId('step-verify')).toBeDefined()

    await user.click(screen.getByTestId('cancel-provisioning'))
    await waitFor(() => expect(screen.queryByTestId('cancel-provisioning')).toBeNull())
    await user.keyboard('{Escape}')
    await dialogGone()
    expect(removeHostCalls).toEqual([])
  })
})
