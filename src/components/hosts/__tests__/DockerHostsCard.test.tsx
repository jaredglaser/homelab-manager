import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test'
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session'
import { OPERATOR_DENIED_COPY, VIEWER_DENIED_COPY } from '@/hooks/useAuth'
import { cleanup, render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import { setupUser, type TestUser } from '@/lib/test/user-event'
import { QueryClient, QueryClientProvider, notifyManager } from '@tanstack/react-query'
import { mockModule } from '@/lib/test/mock-module'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'
import { DASHBOARD_UNREACHABLE_MESSAGE, HOST_CREATE_FAILED_MESSAGE, removalFailureMessage } from '@/lib/errors/server-fn-error-copy'
import { hostFailureMessage } from '@/lib/errors/host-failure-copy'
import { tlsFailureGuidance, tlsFailureMessage } from '@/lib/errors/tls-failure-copy'
import {
  ENROLLMENT_ALREADY_RUNNING_MESSAGE,
  ENROLLMENT_ERRORED_MESSAGE,
  ENROLLMENT_INTERRUPTED_MESSAGE,
  ENROLLMENT_RUNNING_MESSAGE,
  ENROLLMENT_START_FAILED_MESSAGE,
  VERIFY_ERRORED_MESSAGE,
  VERIFY_INTERRUPTED_MESSAGE,
  enrolledOverPlainHttpMessage,
  enrollmentRowFeedback,
  hostRunRefusalMessage,
  hostVerifiedMessage,
  tlsRotatedMessage,
} from '@/lib/hosts/enrollment-feedback'
import { AGENT_UPDATE_ERRORED_MESSAGE } from '@/lib/errors/agent-route-failure-copy'
import { VERIFY_KEEPS_RUNNING_MESSAGE } from '@/components/hosts/wizard-steps/VerifyConnectionStep'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { PLAINTEXT_ENROLL_CONFIRM_LABEL, PLAINTEXT_ENROLL_TITLE, UNKNOWN_STACKS_MESSAGE, plaintextEnrollMessage, runningStacksMessage } from '@/components/hosts/HostDialogs'
// Registers RTL auto-cleanup: without it, earlier tests' renders stay mounted and
// screen.* queries and clicks leak into whichever wizard was mounted first.
import '@/lib/test/testing-library'
import type { HostListItem } from '@/lib/hosts/host-utils'
import type { AgentInventoryEntry, AgentUpdateStatus, HostRunRefusalCode, TlsEnrollmentStatus } from '@/lib/hosts/agent-inventory'
import type { StackSummary } from '@/types/stacks'
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory'
import type { HealthCheckResult, RotateHostTlsResult } from '@/data/hosts/handlers'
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

type EnrollmentEnd =
  | { ok: true; agentUrl: string; enrolledOverPlainHttp?: boolean }
  | { ok: false; code: TlsFailureCode; message: string }
  | 'interrupted'
  | 'errored'
let rotateTlsCalls: Array<{ data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean } }> = []
let rotateTlsStartError: unknown = null
let rotateTlsRefusal: HostRunRefusalCode | null = null
let failures: Partial<Record<number, AgentInventoryEntry['failure']>> = {}
let updates: Partial<Record<number, AgentUpdateStatus>> = {}
let rotateTlsStartGate: Promise<void> | null = null
let beforeStartAnswer: (() => void) | null = null
let enrollments: Partial<Record<number, TlsEnrollmentStatus>> = {}
let enrollmentTick = 0
const nextEnrollmentAt = () => new Date(Date.UTC(2026, 11, 16, 10, 0, enrollmentTick++)).toISOString()

const rotateHostTls = async (data: {
  data: { hostId: number; agentUrl?: string; acceptPlaintextEnrollment?: boolean }
}): Promise<RotateHostTlsResult> => {
  rotateTlsCalls.push(data)
  if (rotateTlsStartGate) await rotateTlsStartGate
  if (rotateTlsStartError != null) return await rejectWith(rotateTlsStartError)
  const { hostId } = data.data
  const at = nextEnrollmentAt()
  if (rotateTlsRefusal) return { hostId, at, started: false, code: rotateTlsRefusal }
  enrollments[hostId] = { state: 'running', at }
  beforeStartAnswer?.()
  return { hostId, at, started: true }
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
    failure: failures[host.id] ?? null,
    update: updates[host.id] ?? null,
    enrollment: enrollments[host.id] ?? null,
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

let pushInventory: ((snapshot: { entries: AgentInventoryEntry[] }) => void) | null = null
// Async act: the card acts on the end of a run in a promise continuation, one step after the snapshot lands.
const pushHosts = () => act(() => Promise.resolve(pushInventory?.({ entries: hostsRows.map(toInventoryEntry) })))

async function startEnrollmentElsewhere(hostId: number): Promise<void> {
  enrollments[hostId] = { state: 'running', at: nextEnrollmentAt() }
  await pushHosts()
}

async function endEnrollment(hostId: number, end: EnrollmentEnd): Promise<void> {
  await waitFor(() => expect(enrollments[hostId]?.state).toBe('running'))
  const at = nextEnrollmentAt()
  if (end === 'interrupted' || end === 'errored') {
    enrollments[hostId] = { state: end, at }
  } else if (end.ok) {
    const firstVerification = hostsRows.find((host) => host.id === hostId)?.status === 'pending'
    enrollments[hostId] = {
      state: 'done',
      at,
      result: { ok: true, agentUrl: end.agentUrl, enrolledOverPlainHttp: end.enrolledOverPlainHttp === true, firstVerification },
    }
    hostsRows = hostsRows.map((host) => (host.id === hostId ? { ...host, agentUrl: end.agentUrl, status: 'healthy' } : host))
  } else {
    enrollments[hostId] = { state: 'done', at, result: end }
  }
  await pushHosts()
}

mock.module('@/lib/mux/use-mux-channel', () => ({
  useMuxChannel: (_channel: unknown, options: { onData: (snapshot: { entries: AgentInventoryEntry[] }) => void }) => {
    pushInventory = options.onData
    return { isConnected: true, error: null }
  },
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

let listStacks: () => Promise<Array<Pick<StackSummary, 'name' | 'host'>>> = () => Promise.resolve([])
void mock.module('@/data/stacks/functions', () => ({ listStacks: () => listStacks() }))

type InventoryContainer = Pick<DockerInventorySnapshotContainer, 'host' | 'composeProject' | 'state'>
let containers: InventoryContainer[] = []
void mock.module('@/hooks/useDockerInventory', () => ({
  useDockerInventory: () => ({
    inventory: new Map(containers.map((container, index) => [`${container.host}/${index}`, container])),
    isConnected: true,
    error: null,
  }),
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
  listStacks = () => Promise.resolve([])
  containers = []
  rotateTlsCalls.length = 0
  rotateTlsStartError = null
  rotateTlsRefusal = null
  failures = {}
  updates = {}
  rotateTlsStartGate = null
  beforeStartAnswer = null
  enrollments = {}
  enrollmentTick = 0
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
  createPendingHostResult = Promise.resolve({
    host: makeHost({ status: 'pending' }),
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
  })
  healthCheckResult = Promise.resolve({ hostId: 1, healthy: true })
})

beforeEach(() => {
  seedSession('admin')
})

describe('DockerHostsCard stacks named in the Remove dialog', () => {
  async function openRemove(user: TestUser): Promise<HTMLElement> {
    renderCard()
    await user.click(await screen.findByLabelText('Remove server1'))
    return await screen.findByRole('alertdialog')
  }

  const appStacks = [
    { name: 'immich', host: 'server1' },
    { name: 'caddy', host: 'server1' },
    { name: 'stopped', host: 'server1' },
    { name: 'elsewhere', host: 'server2' },
  ]
  const seenContainers: InventoryContainer[] = [
    { host: 'server1', composeProject: 'immich', state: 'running' },
    { host: 'server1', composeProject: 'immich', state: 'running' },
    { host: 'server1', composeProject: 'caddy', state: 'restarting' },
    { host: 'server1', composeProject: 'stopped', state: 'exited' },
    { host: 'server2', composeProject: 'stopped', state: 'running' },
    { host: 'server2', composeProject: 'elsewhere', state: 'running' },
    { host: 'server1', composeProject: 'not-in-the-app', state: 'running' },
    { host: 'server1', composeProject: null, state: 'running' },
  ]

  it('names each of the app\'s stacks that runs on this host once, and no other', async () => {
    listStacks = () => Promise.resolve(appStacks)
    containers = seenContainers
    const dialog = await openRemove(setupUser())
    expect(await within(dialog).findByText(runningStacksMessage(['caddy', 'immich'], true))).toBeDefined()
  })

  it('names the stacks last seen running on an offline host, and still removes it', async () => {
    hostsRows = [makeHost({ status: 'unhealthy' })]
    listStacks = () => Promise.resolve(appStacks)
    containers = seenContainers
    const user = setupUser()
    const dialog = await openRemove(user)
    expect(await within(dialog).findByText(runningStacksMessage(['caddy', 'immich'], false))).toBeDefined()
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeHostCalls).toEqual([1]))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it.each([
    ['whose stacks are all stopped', () => { containers = seenContainers.filter(({ composeProject }) => composeProject === 'stopped') }],
    ['without stacks in the app', () => { listStacks = () => Promise.resolve([{ name: 'elsewhere', host: 'server2' }]) }],
  ])('does not mention running stacks on a host %s', async (_label, arrange) => {
    listStacks = () => Promise.resolve(appStacks)
    arrange()
    const dialog = await openRemove(setupUser())
    await waitFor(() => expect(dialog.textContent).not.toMatch(/\bstacks? (keeps?|that|was|were)\b/i))
  })

  it.each([
    ['the stack list cannot be loaded', () => { listStacks = () => Promise.reject(new Error('no answer')) }],
    ['no container of the host is known', () => {
      listStacks = () => Promise.resolve(appStacks)
      containers = seenContainers.filter(({ host }) => host === 'server2')
    }],
  ])('warns in general when %s', async (_label, arrange) => {
    arrange()
    const dialog = await openRemove(setupUser())
    expect(await within(dialog).findByText(UNKNOWN_STACKS_MESSAGE)).toBeDefined()
  })
})

describe('DockerHostsCard certificate enrollment from a host row', () => {
  const rotateButton = () => screen.getByLabelText<HTMLButtonElement>('Rotate TLS on server1')
  const updateButton = () => screen.getByLabelText<HTMLButtonElement>('Update agent on server1')
  const rowLine = () => within(screen.getByTestId('agent-row-server1')).queryByRole('status')?.textContent ?? null
  const UNREACHABLE = { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' } as const
  const UNREACHABLE_LINE = tlsFailureMessage('agent_unreachable', 'verifiedRow', 'ECONNREFUSED')
  const PLAIN_HTTP = { ok: false, code: 'plaintext_confirmation_required', message: 'plain http' } as const

  async function pressRotate(user: TestUser) {
    renderCard()
    await screen.findByText('server1')
    await user.click(rotateButton())
  }

  it('clears the last red update result as soon as Rotate TLS is pressed', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    updates[1] = { state: 'errored', at: nextEnrollmentAt() }
    await pushHosts()
    await waitFor(() => expect(rowLine()).not.toBeNull())
    let answer!: () => void
    rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
    await user.click(rotateButton())
    await waitFor(() => expect(rowLine()).toBeNull())
    await act(async () => {
      answer()
      await rotateTlsStartGate
    })
  })

  it('starts a run and returns, shows the row as enrolling, then reports the rotation on the row without a toast', async () => {
    const user = setupUser()
    await pressRotate(user)
    expect(rotateTlsCalls).toEqual([{ data: { hostId: 1, acceptPlaintextEnrollment: false } }])
    await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    expect(rotateButton().disabled).toBe(true)
    expect(updateButton().disabled).toBe(true)

    await endEnrollment(1, { ok: true, agentUrl: 'https://server1:9443' })
    await waitFor(() => expect(rowLine()).toBe(tlsRotatedMessage('https://server1:9443')))
    expect(screen.getByText('https://server1:9443')).toBeDefined()
    expect(rotateButton().disabled).toBe(false)
    expect(updateButton().disabled).toBe(false)
    expect(toasts).toEqual([])
  })

  it('shows the row as enrolling while the start request is still unanswered', async () => {
    const user = setupUser()
    let answer!: () => void
    rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
    await pressRotate(user)
    await waitFor(() => expect(rotateButton().disabled).toBe(true))
    expect(rowLine()).toBeNull()
    await act(async () => {
      answer()
      await rotateTlsStartGate
    })
    await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
  })

  it('reports a run that ended before the answer that started it arrived', async () => {
    const user = setupUser()
    beforeStartAnswer = () => {
      enrollments[1] = { state: 'done', at: nextEnrollmentAt(), result: UNREACHABLE }
      pushInventory?.({ entries: hostsRows.map(toInventoryEntry) })
    }
    await pressRotate(user)
    await waitFor(() => expect(rowLine()).toBe(UNREACHABLE_LINE))
    expect(toasts).toEqual([])
  })

  it('reads the list again after a refusal, so the run in the way shows without a live update', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    rotateTlsRefusal = 'enrollment_already_running'
    enrollments[1] = { state: 'running', at: nextEnrollmentAt() }
    await user.click(rotateButton())
    await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
  })

  it('shows a failure on the row, with Rotate TLS as the retry, and toasts nothing', async () => {
    const user = setupUser()
    await pressRotate(user)
    await endEnrollment(1, UNREACHABLE)
    await waitFor(() => expect(rowLine()).toBe(UNREACHABLE_LINE))
    expect(toasts).toEqual([])
    expect(rotateButton().disabled).toBe(false)
  })

  it('refuses a second run with the already-running toast and changes nothing', async () => {
    const user = setupUser()
    rotateTlsRefusal = 'enrollment_already_running'
    await pressRotate(user)
    await waitFor(() => expect(toasts).toEqual([{ message: ENROLLMENT_ALREADY_RUNNING_MESSAGE, severity: 'error' }]))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(enrollments).toEqual({})
  })

  it('names the agent update in a toast when that is what holds the host', async () => {
    const user = setupUser()
    rotateTlsRefusal = 'update_already_running'
    await pressRotate(user)
    const refusal = hostRunRefusalMessage('update_already_running')
    await waitFor(() => expect(toasts).toEqual([{ message: refusal, severity: 'error' }]))
    expect(rowLine()).toBeNull()
    expect(enrollments).toEqual({})
  })

  describe('when the start request fails', () => {
    let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>
    beforeEach(() => {
      errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    })
    afterEach(() => {
      errorSpy.mockRestore()
    })

    it.each([
      ['with an error', new Error('Session expired'), ENROLLMENT_START_FAILED_MESSAGE],
      ['without an Error', 'boom', ENROLLMENT_START_FAILED_MESSAGE],
      ['in the browser', new TypeError('Failed to fetch'), DASHBOARD_UNREACHABLE_MESSAGE],
    ])('%s, says so on the row, without a toast or the server text, and frees the row', async (_label, reason, message) => {
      const user = setupUser()
      rotateTlsStartError = reason
      await pressRotate(user)
      await waitFor(() => expect(rowLine()).toBe(message))
      expect(toasts).toEqual([])
      expect(rotateButton().disabled).toBe(false)
      expect(screen.queryByText('Session expired')).toBeNull()
    })
  })

  describe('when the agent only answers over plain HTTP', () => {
    const question = () => within(screen.getByRole('alertdialog'))

    async function reachTheQuestion(user: TestUser) {
      await pressRotate(user)
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(question().getByText(PLAINTEXT_ENROLL_TITLE)).toBeDefined())
    }

    it('asks in the tab that started the run, names the host, and toasts nothing', async () => {
      const user = setupUser()
      await reachTheQuestion(user)
      expect(question().getByText(plaintextEnrollMessage('server1'))).toBeDefined()
      expect(rotateTlsCalls).toEqual([{ data: { hostId: 1, acceptPlaintextEnrollment: false } }])
      expect(toasts).toEqual([])
    })

    it('changes nothing on Cancel, and the row keeps saying what is needed', async () => {
      const user = setupUser()
      await reachTheQuestion(user)
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(rotateTlsCalls).toHaveLength(1)
      expect(rowLine()).toBe(tlsFailureMessage('plaintext_confirmation_required', 'verifiedRow'))
      expect(rotateButton().disabled).toBe(false)
      expect(toasts).toEqual([])
    })

    it('starts a second run with the confirmation, then tells the user to compare the fingerprint', async () => {
      const user = setupUser()
      await reachTheQuestion(user)
      await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
      await waitFor(() => expect(rotateTlsCalls).toEqual([{ data: { hostId: 1, acceptPlaintextEnrollment: false } }, { data: { hostId: 1, acceptPlaintextEnrollment: true } }]))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))

      await endEnrollment(1, { ok: true, agentUrl: 'https://server1:9090', enrolledOverPlainHttp: true })
      await waitFor(() => expect(rowLine()).toBe(enrolledOverPlainHttpMessage('https://server1:9090')))
      expect(within(screen.getByTestId('agent-row-server1')).getByText('Online')).toBeDefined()
      expect(toasts).toEqual([])
    })

    it('asks again when the confirmed run is pressed once more without confirming', async () => {
      const user = setupUser()
      await reachTheQuestion(user)
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await user.click(rotateButton())
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(question().getByText(PLAINTEXT_ENROLL_TITLE)).toBeDefined())
      expect(rotateTlsCalls).toEqual([{ data: { hostId: 1, acceptPlaintextEnrollment: false } }, { data: { hostId: 1, acceptPlaintextEnrollment: false } }])
    })
  })

  describe('when more than one agent only answers over plain HTTP', () => {
    const ROTATE_CALL = { data: { hostId: 1, acceptPlaintextEnrollment: false } }
    const asks = (name: string) =>
      waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain(plaintextEnrollMessage(name)))
    const confirmedHosts = () => rotateTlsCalls.filter(({ data }) => data.acceptPlaintextEnrollment).map(({ data }) => data.hostId)

    beforeEach(() => {
      hostsRows = [makeHost(), makeHost({ id: 2, name: 'server2' })]
    })

    async function rotateBoth(user: TestUser) {
      renderCard()
      await screen.findByText('server2')
      await user.click(rotateButton())
      await user.click(screen.getByLabelText('Rotate TLS on server2'))
      expect(rotateTlsCalls).toEqual([ROTATE_CALL, { data: { hostId: 2, acceptPlaintextEnrollment: false } }])
    }

    it.each([
      [1, 2],
      [2, 1],
    ])('keeps the question on host %d when host %d ends the same way, then asks about that one', async (first, second) => {
      const user = setupUser()
      await rotateBoth(user)
      await endEnrollment(first, PLAIN_HTTP)
      await asks(`server${first}`)
      await endEnrollment(second, PLAIN_HTTP)
      await asks(`server${first}`)

      await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
      await asks(`server${second}`)
      expect(confirmedHosts()).toEqual([first])
      await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
      await waitFor(() => expect(confirmedHosts()).toEqual([first, second]))
      await waitFor(() => expect(screen.queryAllByRole('alertdialog')).toHaveLength(0))
    })

    it('asks about the second host after Cancel on the first, and enrolls neither until it is told to', async () => {
      const user = setupUser()
      await rotateBoth(user)
      await endEnrollment(1, PLAIN_HTTP)
      await endEnrollment(2, PLAIN_HTTP)
      await asks('server1')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await asks('server2')
      expect(confirmedHosts()).toEqual([])
      await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
      await waitFor(() => expect(confirmedHosts()).toEqual([2]))
    })

    it('takes a double click as an answer for the first host only', async () => {
      const user = setupUser()
      await rotateBoth(user)
      await endEnrollment(1, PLAIN_HTTP)
      await endEnrollment(2, PLAIN_HTTP)
      await asks('server1')
      const confirm = screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL })
      fireEvent.click(confirm)
      fireEvent.click(confirm)
      await asks('server2')
      expect(confirmedHosts()).toEqual([1])
    })

    it('drops the question of a host that was removed elsewhere and asks about the next', async () => {
      const user = setupUser()
      await rotateBoth(user)
      await endEnrollment(1, PLAIN_HTTP)
      await endEnrollment(2, PLAIN_HTTP)
      await asks('server1')
      hostsRows = hostsRows.filter((host) => host.id !== 1)
      await pushHosts()
      await asks('server2')
      hostsRows = []
      await pushHosts()
      await waitFor(() => expect(screen.queryAllByRole('alertdialog')).toHaveLength(0))
      expect(confirmedHosts()).toEqual([])
    })

    it('drops the question once another tab starts the next run on its host', async () => {
      const user = setupUser()
      await pressRotate(user)
      await endEnrollment(1, PLAIN_HTTP)
      await asks('server1')
      await startEnrollmentElsewhere(1)
      await waitFor(() => expect(screen.queryAllByRole('alertdialog')).toHaveLength(0))
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(rowLine()).toBe(tlsFailureMessage('plaintext_confirmation_required', 'verifiedRow')))
      expect(screen.queryAllByRole('alertdialog')).toHaveLength(0)
    })
  })

  describe('while another modal on the page is open', () => {
    const OTHERS = {
      dialog: (
        <Dialog open busy={false}>
          <DialogContent>
            <DialogTitle>Add ZFS node</DialogTitle>
          </DialogContent>
        </Dialog>
      ),
      'navigation sheet': (
        <Sheet open busy={false}>
          <SheetContent>
            <SheetTitle>Navigation</SheetTitle>
          </SheetContent>
        </Sheet>
      ),
    }
    let errors: ReturnType<typeof spyOn<Console, 'error'>>
    beforeEach(() => {
      errors = spyOn(console, 'error').mockImplementation(() => undefined)
    })
    afterEach(() => {
      errors.mockRestore()
    })

    function renderPage() {
      renderCard()
      const { rerender } = render(null)
      return { show: (other: keyof typeof OTHERS | null) => rerender(other && OTHERS[other]) }
    }
    const conflicts = () => errors.mock.calls.filter(([message]) => String(message).startsWith('Two modals'))
    const titles = () => [...screen.queryAllByRole('dialog'), ...screen.queryAllByRole('alertdialog')].map((dialog) => dialog.querySelector('[data-slot$="-title"]')?.textContent)

    it.each(['dialog', 'navigation sheet'] as const)('waits behind a %s that is not this card\'s, and asks once it closes', async (other) => {
      const user = setupUser()
      const { show } = renderPage()
      await screen.findByText('server1')
      await user.click(rotateButton())
      show(other)
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(enrollments[1]?.state).toBe('done'))
      expect(titles()).toHaveLength(1)
      expect(titles()).not.toContain(PLAINTEXT_ENROLL_TITLE)

      show(null)
      await waitFor(() => expect(titles()).toEqual([PLAINTEXT_ENROLL_TITLE]))
      expect(conflicts()).toEqual([])
    })

    it('holds the second question while a dialog opened between the two is open', async () => {
      const user = setupUser()
      hostsRows = [makeHost(), makeHost({ id: 2, name: 'server2' })]
      const { show } = renderPage()
      await screen.findByText('server2')
      await user.click(rotateButton())
      await user.click(screen.getByLabelText('Rotate TLS on server2'))
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(titles()).toEqual([PLAINTEXT_ENROLL_TITLE]))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      show('dialog')
      await endEnrollment(2, PLAIN_HTTP)
      await waitFor(() => expect(titles()).toEqual(['Add ZFS node']))

      show(null)
      await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain(plaintextEnrollMessage('server2')))
      expect(conflicts()).toEqual([])
    })
  })

  describe('when the run records no result', () => {
    it('says the result was not recorded after a dashboard restart, without a toast, and frees the row', async () => {
      const user = setupUser()
      await pressRotate(user)
      await endEnrollment(1, 'interrupted')
      await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_INTERRUPTED_MESSAGE))
      expect(rotateButton().disabled).toBe(false)
      expect(toasts).toEqual([])
    })

    it('says the run stopped with an error, without a toast, and frees the row', async () => {
      const user = setupUser()
      await pressRotate(user)
      await endEnrollment(1, 'errored')
      await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_ERRORED_MESSAGE))
      expect(toasts).toEqual([])
      expect(rotateButton().disabled).toBe(false)
    })
  })

  describe('a run this tab did not start', () => {
    async function watchFromAnotherTab() {
      renderCard()
      await screen.findByText('server1')
      await startEnrollmentElsewhere(1)
      await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    }

    it('shows the running line with the row\'s actions disabled, then the result, without a toast', async () => {
      await watchFromAnotherTab()
      expect(rotateButton().disabled).toBe(true)
      expect(updateButton().disabled).toBe(true)
      await endEnrollment(1, UNREACHABLE)
      await waitFor(() => expect(rowLine()).toBe(UNREACHABLE_LINE))
      expect(rotateButton().disabled).toBe(false)
      expect(toasts).toEqual([])
    })

    it('does not open the plain HTTP question, and the row says where the confirmation is asked', async () => {
      await watchFromAnotherTab()
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(rowLine()).toBe(tlsFailureMessage('plaintext_confirmation_required', 'verifiedRow')))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(toasts).toEqual([])
    })

    it.each(['operator', 'viewer'] as const)('shows a %s the running line and the result', async (role) => {
      seedSession(role)
      await watchFromAnotherTab()
      await endEnrollment(1, { ok: true, agentUrl: 'https://server1:9443' })
      await waitFor(() => expect(rowLine()).toBe(tlsRotatedMessage('https://server1:9443')))
    })
  })

  describe('after a reload', () => {
    it('shows a run that is still going, with the row\'s actions disabled, then its result', async () => {
      enrollments[1] = { state: 'running', at: nextEnrollmentAt() }
      renderCard()
      await screen.findByText('server1')
      await waitFor(() => expect(rowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
      expect(rotateButton().disabled).toBe(true)
      await endEnrollment(1, { ok: true, agentUrl: 'https://server1:9443' })
      await waitFor(() => expect(rowLine()).toBe(tlsRotatedMessage('https://server1:9443')))
    })

    it('still says a plain HTTP agent waits for the confirmation, and Rotate TLS asks again', async () => {
      const user = setupUser()
      enrollments[1] = { state: 'done', at: nextEnrollmentAt(), result: PLAIN_HTTP }
      renderCard()
      await screen.findByText('server1')
      await waitFor(() => expect(rowLine()).toBe(tlsFailureMessage('plaintext_confirmation_required', 'verifiedRow')))
      expect(screen.queryByText(PLAINTEXT_ENROLL_TITLE)).toBeNull()
      await user.click(rotateButton())
      await endEnrollment(1, PLAIN_HTTP)
      await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByText(PLAINTEXT_ENROLL_TITLE)).toBeDefined())
    })

    it.each<[string, EnrollmentEnd]>([
      ['a failed verification', UNREACHABLE],
      ['a verification the dashboard restarted under', 'interrupted'],
      ['a verification that stopped with an error', 'errored'],
    ])('still shows %s on a host that was never verified', async (_name, end) => {
      hostsRows = [makeHost({ status: 'pending' })]
      const at = nextEnrollmentAt()
      const status: TlsEnrollmentStatus = typeof end === 'string' ? { state: end, at } : { state: 'done', at, result: { ...UNREACHABLE } }
      enrollments[1] = status
      renderCard()
      await screen.findByText('server1')
      await waitFor(() => expect(rowLine()).toBe(enrollmentRowFeedback(status, { pending: true }).message))
      expect(screen.getByLabelText<HTMLButtonElement>('Finish setup of server1').disabled).toBe(false)
    })

    it('says nothing about a run that had already ended', async () => {
      enrollments[1] = { state: 'done', at: nextEnrollmentAt(), result: UNREACHABLE }
      renderCard()
      await screen.findByText('server1')
      await pushHosts()
      expect(rowLine()).toBeNull()
      expect(rotateButton().disabled).toBe(false)
    })
  })
})

describe('DockerHostsCard check result', () => {
  const row = () => within(screen.getByTestId('agent-row-server1'))
  const OFFLINE = { code: 'offline', message: 'connect ECONNREFUSED 10.0.0.5:9090' } as const
  const HEALTH_TEXT = /^The host did not answer the health check\./

  async function pressCheck(user: TestUser) {
    await user.click(await screen.findByLabelText('Check server1'))
    await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Check server1').disabled).toBe(false))
  }

  it('shows an unhealthy result on the row, without a toast', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    hostsRows = [makeHost({ status: 'unhealthy' })]
    failures[1] = OFFLINE
    healthCheckResult = Promise.resolve({ hostId: 1, healthy: false, ...OFFLINE })
    await pressCheck(user)
    expect(row().getByText(HEALTH_TEXT)).toBeDefined()
    expect(row().getByText(OFFLINE.message)).toBeDefined()
    expect(toasts).toEqual([])
  })

  it('toasts an unhealthy result the row does not carry', async () => {
    const user = setupUser()
    healthCheckResult = Promise.resolve({ hostId: 1, healthy: false, ...OFFLINE })
    renderCard()
    await pressCheck(user)
    expect(toasts).toEqual([{ message: hostFailureMessage(OFFLINE.code, OFFLINE.message), severity: 'error' }])
  })

  it.each(['pending', 'unhealthy'] as const)('replaces the last red result of the %s host with the health text', async (status) => {
    const user = setupUser()
    hostsRows = [makeHost({ status })]
    failures[1] = OFFLINE
    healthCheckResult = Promise.resolve({ hostId: 1, healthy: false, ...OFFLINE })
    renderCard()
    await screen.findByText('server1')
    await startEnrollmentElsewhere(1)
    await endEnrollment(1, 'errored')
    await waitFor(() => expect(row().getByRole('status')).toBeDefined())
    expect(row().queryAllByText(HEALTH_TEXT)).toHaveLength(0)
    expect(row().queryAllByText(OFFLINE.message)).toHaveLength(0)

    await pressCheck(user)
    expect(row().queryAllByRole('status')).toHaveLength(0)
    expect(row().getByText(HEALTH_TEXT)).toBeDefined()
    expect(row().getByText(OFFLINE.message)).toBeDefined()
    expect(toasts).toEqual([])
  })

  it.each<[string, EnrollmentEnd]>([
    ['a success line', { ok: true, agentUrl: 'https://server1:9443' }],
    ['the plain HTTP question', { ok: false, code: 'plaintext_confirmation_required', message: 'plain http' }],
  ])('keeps %s', async (_name, end) => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    await startEnrollmentElsewhere(1)
    await endEnrollment(1, end)
    const line = () => row().getByRole('status').textContent
    await waitFor(() => expect(line()).not.toBe(ENROLLMENT_RUNNING_MESSAGE))
    const before = line()
    await pressCheck(user)
    expect(line()).toBe(before)
  })
})

describe('DockerHostsCard newest result or health text', () => {
  const UNREACHABLE = { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' } as const
  const RED = tlsFailureMessage('agent_unreachable', 'verifiedRow')
  const EXPIRED = { code: 'certificate-rejected', message: 'CERT_HAS_EXPIRED' } as const
  const row = () => within(screen.getByTestId('agent-row-server1'))
  const line = () => row().queryByRole('status')?.textContent ?? null

  async function pushHealth(status: HostListItem['status'], failure: AgentInventoryEntry['failure'] = null) {
    hostsRows = [makeHost({ status })]
    failures[1] = failure
    await pushHosts()
  }

  it('gives way to a health failure that came after the run, and shows again while the host is online', async () => {
    renderCard()
    await screen.findByText('server1')
    await startEnrollmentElsewhere(1)
    await endEnrollment(1, UNREACHABLE)
    await waitFor(() => expect(line()).toBe(RED))

    await pushHealth('unhealthy', EXPIRED)
    await waitFor(() => expect(row().queryAllByText(EXPIRED.message)).toHaveLength(1))
    expect(line()).toBeNull()

    await pushHealth('healthy')
    await waitFor(() => expect(line()).toBe(RED))
  })

  it('stays when one snapshot brings the end of the run and a new health state', async () => {
    renderCard()
    await screen.findByText('server1')
    await startEnrollmentElsewhere(1)
    hostsRows = [makeHost({ status: 'unhealthy' })]
    failures[1] = EXPIRED
    await endEnrollment(1, UNREACHABLE)
    await waitFor(() => expect(line()).toBe(RED))
    expect(row().queryAllByText(EXPIRED.message)).toHaveLength(0)

    await pushHosts()
    expect(line()).toBe(RED)
  })

  it('shows a run that failed while the user was on another page', async () => {
    const queryClient = newQueryClient()
    const view = mountCard(queryClient)
    await screen.findByText('server1')
    await startEnrollmentElsewhere(1)
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    view.unmount()
    enrollments[1] = { state: 'done', at: nextEnrollmentAt(), result: UNREACHABLE }
    mountCard(queryClient)
    await waitFor(() => expect(line()).toBe(RED))
  })

  it('shows a new failure stamped before the cleared one, after the server clock stepped back', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    enrollmentTick = 50
    await startEnrollmentElsewhere(1)
    await endEnrollment(1, UNREACHABLE)
    await waitFor(() => expect(line()).toBe(RED))
    enrollmentTick = 10
    await user.click(screen.getByLabelText('Rotate TLS on server1'))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    await endEnrollment(1, UNREACHABLE)
    await waitFor(() => expect(line()).toBe(RED))
  })

  const FAILED = (at: number): TlsEnrollmentStatus => ({ state: 'done', at: new Date(Date.UTC(2026, 11, 16, 10, at)).toISOString(), result: UNREACHABLE })
  const RUNNING = (at: number): TlsEnrollmentStatus => ({ state: 'running', at: new Date(Date.UTC(2026, 11, 16, 10, at)).toISOString() })

  async function pushRun(run: TlsEnrollmentStatus) {
    enrollments[1] = run
    await pushHosts()
  }

  it('shows the failure again after a late snapshot from before the run ended', async () => {
    renderCard()
    await screen.findByText('server1')
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
    await pushRun(RUNNING(1))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
  })

  it('shows the failure a half-set-up host loaded with again after a late snapshot', async () => {
    const onRow = tlsFailureMessage('agent_unreachable', 'halfSetUpRow')
    hostsRows = [makeHost({ status: 'pending' })]
    enrollments[1] = FAILED(2)
    renderCard()
    await screen.findByText('server1')
    expect(line()).toBe(onRow)
    await pushRun(RUNNING(1))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(onRow))
  })

  it('ends on the newer success after a late snapshot with an older failure', async () => {
    const success: TlsEnrollmentStatus = { state: 'done', at: nextEnrollmentAt().replace('T10', 'T11'), result: { ok: true, agentUrl: 'https://server1:9443', enrolledOverPlainHttp: false, firstVerification: false } }
    renderCard()
    await screen.findByText('server1')
    await pushRun(success)
    await waitFor(() => expect(line()).toBe(tlsRotatedMessage('https://server1:9443')))
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
    await pushRun(success)
    await waitFor(() => expect(line()).toBe(tlsRotatedMessage('https://server1:9443')))
  })

  it('keeps a cleared failure cleared when stale snapshots arrive after the press', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
    await user.click(screen.getByLabelText('Check server1'))
    await waitFor(() => expect(line()).toBeNull())
    await pushRun(RUNNING(1))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBeNull())
  })

  it('keeps the newer health text after a late snapshot', async () => {
    renderCard()
    await screen.findByText('server1')
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
    await pushHealth('unhealthy', EXPIRED)
    await waitFor(() => expect(line()).toBeNull())
    hostsRows = [makeHost()]
    await pushRun(RUNNING(1))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    hostsRows = [makeHost({ status: 'unhealthy' })]
    await pushRun(FAILED(2))
    await waitFor(() => expect(row().queryAllByText(EXPIRED.message)).toHaveLength(1))
    expect(line()).toBeNull()
  })

  it.each([
    ['certificate run', 1, 2, RED],
    ['update', 2, 1, AGENT_UPDATE_ERRORED_MESSAGE],
  ])('shows the %s when one snapshot brings both runs and it is the newer', async (_name, updateAt, enrollmentAt, expected) => {
    renderCard()
    await screen.findByText('server1')
    updates[1] = { state: 'errored', at: FAILED(updateAt).at }
    await pushRun(FAILED(enrollmentAt))
    await waitFor(() => expect(line()).toBe(expected))
  })

  it('shows a new certificate failure over a cleared update failure with a later time, after the clock stepped back', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    updates[1] = { state: 'errored', at: FAILED(50).at }
    await pushHosts()
    await waitFor(() => expect(line()).toBe(AGENT_UPDATE_ERRORED_MESSAGE))
    await user.click(screen.getByLabelText('Check server1'))
    await waitFor(() => expect(line()).toBeNull())
    await pushRun(FAILED(2))
    await waitFor(() => expect(line()).toBe(RED))
  })

  it('shows the running line, not the older ended run that arrives with it', async () => {
    renderCard()
    await screen.findByText('server1')
    updates[1] = { state: 'errored', at: FAILED(50).at }
    await pushRun(RUNNING(2))
    await waitFor(() => expect(line()).toBe(ENROLLMENT_RUNNING_MESSAGE))
  })

  it('shows a start failure after the health changed under the last red line', async () => {
    const user = setupUser()
    const logged = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      renderCard()
      await screen.findByText('server1')
      await pushRun(FAILED(2))
      await waitFor(() => expect(line()).toBe(RED))
      await pushHealth('unhealthy', EXPIRED)
      await waitFor(() => expect(line()).toBeNull())
      rotateTlsStartError = new Error('boom')
      await user.click(screen.getByLabelText('Rotate TLS on server1'))
      await waitFor(() => expect(line()).toBe(ENROLLMENT_START_FAILED_MESSAGE))
      expect(row().queryAllByText(EXPIRED.message)).toHaveLength(0)
    } finally {
      logged.mockRestore()
    }
  })

  it('leaves the failed verification of a host that has since been verified off the row after a reload', async () => {
    hostsRows = [makeHost({ status: 'pending' })]
    enrollments[1] = { state: 'done', at: nextEnrollmentAt(), result: UNREACHABLE }
    renderCard()
    await screen.findByText('server1')
    expect(line()).toBe(tlsFailureMessage('agent_unreachable', 'halfSetUpRow'))
    cleanup()
    hostsRows = [makeHost()]
    renderCard()
    await screen.findByText('server1')
    expect(line()).toBeNull()
  })

  it.each([
    ['Check', 'Check server1'],
    ['Rotate TLS', 'Rotate TLS on server1'],
  ])('clears a start failure as soon as %s is pressed', async (_name, label) => {
    const user = setupUser()
    const logged = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      rotateTlsStartError = new Error('boom')
      renderCard()
      await user.click(await screen.findByLabelText('Rotate TLS on server1'))
      await waitFor(() => expect(line()).toBe(ENROLLMENT_START_FAILED_MESSAGE))
      rotateTlsStartError = null
      let answer!: () => void
      rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
      await user.click(screen.getByLabelText(label))
      await waitFor(() => expect(line()).toBeNull())
      await act(async () => {
        answer()
        await rotateTlsStartGate
      })
    } finally {
      logged.mockRestore()
    }
  })

  it('toasts a start failure for a host that left the list before the answer', async () => {
    const user = setupUser()
    const logged = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      let answer!: () => void
      rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
      rotateTlsStartError = new Error('Host with id 1 not found')
      renderCard()
      await user.click(await screen.findByLabelText('Rotate TLS on server1'))
      hostsRows = []
      await pushHosts()
      await waitFor(() => expect(screen.queryAllByTestId('agent-row-server1')).toHaveLength(0))
      answer()
      await waitFor(() => expect(toasts).toEqual([{ message: ENROLLMENT_START_FAILED_MESSAGE, severity: 'error' }]))
    } finally {
      logged.mockRestore()
    }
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
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(updateHostCalls).toEqual([])
    expect(removeHostCalls).toEqual([])
    expect(keypairCalls).toEqual([])
    expect(rotateTlsCalls).toEqual([])
    expect(createPendingHostCalls).toEqual([])
  })

  it('lets an admin use Edit, Remove, Keypair and Rotate TLS', async () => {
    const user = setupUser()
    renderCard()
    await screen.findByText('server1')
    for (const label of ADMIN_ONLY_ROW_ACTIONS) {
      expect(screen.getByLabelText(label).getAttribute('aria-disabled')).toBeNull()
    }

    await user.click(screen.getByLabelText('Edit server1'))
    expect(await screen.findByRole('dialog', { name: 'Edit host' })).toBeDefined()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByLabelText('Remove server1'))
    expect(await screen.findByRole('alertdialog', { name: 'Remove host' })).toBeDefined()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

    await user.click(screen.getByLabelText('Agent keypair of server1'))
    await waitFor(() => expect(keypairCalls).toEqual([{ op: 'view', hostId: 1 }]))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await user.click(screen.getByLabelText('Rotate TLS on server1'))
    await waitFor(() => expect(rotateTlsCalls.map((call) => call.data.hostId)).toEqual([1]))
  })

  it('lets an admin add a Docker host', async () => {
    const user = setupUser()
    renderCard()
    await user.click(screen.getByRole('button', { name: ADD_DOCKER_HOST }))
    await user.type(screen.getByLabelText('Host name'), 'newhost')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(createPendingHostCalls).toEqual([{ name: 'newhost' }]))
  })
})

describe('DockerHostsCard row actions', () => {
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
      await waitFor(() => expect(screen.queryAllByRole('alertdialog').length).toBe(0))
    })

    describe('when the removal fails', () => {
      let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>

      beforeEach(() => {
        errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
      })

      it.each([
        ['the database refused it', new TaggedServerError('change_not_saved', 'reworded by the server')],
        ['the server failed for another reason', new Error('Host is still referenced by a deploy')],
        ['only the text says the host is gone', new Error('Host with id 1 not found')],
        ['the dashboard was never reached', new TypeError('Failed to fetch')],
        ['the rejection is not an Error', 'boom'],
      ])('keeps the dialog open with the failure and shows no toast when %s', async (_reason, error) => {
        const user = setupUser()
        removeHostError = error
        await confirmRemoval(user)
        const alert = await within(screen.getByRole('alertdialog')).findByRole('alert')
        expect(alert.textContent).toBe(removalFailureMessage(error, 'server1'))
        expect(errorSpy).toHaveBeenCalledWith(error)
        expect(toasts).toEqual([])
      })

      it('clears the failure and closes once a second try removes the host', async () => {
        const user = setupUser()
        removeHostError = new TaggedServerError('change_not_saved', 'reworded by the server')
        await confirmRemoval(user)
        await screen.findByRole('alert')
        removeHostError = null
        await user.click(screen.getByRole('button', { name: 'Remove' }))
        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
        expect(toasts).toEqual([{ message: 'Host removed', severity: 'success' }])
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
      await user.clear(screen.getByLabelText('Edit agent URL'))
      await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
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
        await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Edit agent URL')))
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
      expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://10.0.0.9:9090')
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
      await user.clear(screen.getByLabelText('Edit agent URL'))
      await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://10.0.0.9:9090')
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
        await user.clear(screen.getByLabelText('Edit agent URL'))
        await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(screen.queryAllByRole('dialog')).toHaveLength(0))
        await act(() => Promise.resolve(releaseStaleRows()))
        await user.click(screen.getByLabelText('Edit server1'))
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://10.0.0.9:9090')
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
      await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').disabled).toBe(false))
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
    await waitFor(() => expect(rotateTlsCalls).toEqual([{ data: { hostId: 2, acceptPlaintextEnrollment: false } }]))
    await endEnrollment(2, { ok: true, agentUrl: 'https://192.168.1.10:9090' })
    await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('Agent keypair of server2').disabled).toBe(false))

    await user.click(screen.getByLabelText('Agent keypair of server2'))
    await user.click(await screen.findByRole('button', { name: 'Rotate keypair' }))
    await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
    await waitFor(() => expect(keypairCalls).toEqual([{ op: 'view', hostId: 2 }, { op: 'rotate', hostId: 2 }]))
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryAllByRole('dialog').length).toBe(0))

    await user.click(screen.getByLabelText('Remove server2'))
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeHostData).toEqual([{ hostId: 2 }]))
    await waitFor(() => expect(screen.queryAllByRole('alertdialog').length).toBe(0))

    await user.click(screen.getByLabelText('Edit server2'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateHostCalls).toEqual([{ hostId: 2, agentUrl: 'https://192.168.1.10:9090' }]))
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
    await user.clear(within(dialog).getByLabelText('Edit agent URL'))
    await user.type(within(dialog).getByLabelText('Edit agent URL'), agentUrl)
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
      expect(within(firstDialog).getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe(firstUrl)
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
    await user.type(screen.getByLabelText('Host name'), 'newhost')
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
    await user.type(screen.getByLabelText('Host name'), 'newhost')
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
      await user.type(screen.getByLabelText('Host name'), 'server1')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitFor(() => expect(screen.getByTestId('step-host-name')).toBeDefined())
      expect(screen.getByText('A host with this name already exists. Choose another name.').getAttribute('role')).toBe('alert')
      expect(screen.queryByText(/A host named "server1"/)).toBeNull()
      expect(screen.getByLabelText('Host name').getAttribute('aria-invalid')).toBe('true')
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
      await user.type(screen.getByLabelText('Host name'), 'newhost')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect((await screen.findByText('The value for "Host name" was not accepted. Check it and try again.')).closest('[data-testid="step-host-name"]')).not.toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('resumes the host this wizard created when the same name is sent again', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'server1')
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
    await user.type(screen.getByLabelText('Host name'), '  padded-host  ')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => expect(createPendingHostCalls).toEqual([{ name: 'padded-host' }]))
    expect(screen.getByTestId('step-compose').textContent).toMatch(/AGENT_HOST_NAME: padded-host$/m)
  })

  const hostRow = () => within(screen.getByTestId('agent-row-server1'))
  const hostRowLine = () => hostRow().queryByRole('status')?.textContent ?? null
  const dialogGone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  it('starts a run against the typed address, then closes the dialog and reports the verified host on its row, without a toast', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))

    await waitFor(() => expect(rotateTlsCalls).toEqual([{ data: { hostId: 1, agentUrl: 'http://10.1.1.99:9090' } }]))
    await waitFor(() => expect(screen.getByRole('button', { name: /Verifying/ })).toBeDefined())
    expect(screen.getByRole('dialog')).toBeDefined()

    await endEnrollment(1, { ok: true, agentUrl: 'https://10.1.1.99:9090' })
    await dialogGone()
    expect(hostRowLine()).toBe(hostVerifiedMessage('https://10.1.1.99:9090'))
    expect(hostRow().getByText('Online')).toBeDefined()
    expect(updateHostCalls).toEqual([])
    expect(toasts).toEqual([])
  })

  it('a failed verify leaves the stored URL alone', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'the agent could not be reached to create its certificate' })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
    })
    expect(updateHostCalls).toEqual([])
  })

  it('closes on Close while a verification runs, keeps the host, and a failure that arrives later shows on the row only, with Finish setup to retry', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    expect(screen.getAllByRole('button', { name: 'Close' }).length).toBe(1)
    expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true)

    await user.click(screen.getByRole('button', { name: 'Close' }))
    await dialogGone()
    expect(removeHostCalls).toEqual([])
    await waitFor(() => expect(hostRowLine()).toBe(ENROLLMENT_RUNNING_MESSAGE))
    const finishSetup = () => hostRow().getByRole<HTMLButtonElement>('button', { name: 'Finish setup of server1' })
    expect(finishSetup().disabled).toBe(true)

    await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'late failure after close' })
    const message = tlsFailureMessage('agent_unreachable', 'halfSetUpRow', 'late failure after close')
    await waitFor(() => expect(hostRowLine()).toBe(message))
    expect(toasts).toEqual([])
    expect(screen.queryByRole('dialog')).toBeNull()

    expect(finishSetup().disabled).toBe(false)
    await user.click(finishSetup())
    await waitFor(() => expect(screen.getByTestId('step-compose')).toBeDefined())
    expect(createPendingHostResumeIds.at(-1)).toBe(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByTestId('step-env').textContent).toContain('wizard-key-x')
  })

  it('shows a failed verification only in the open dialog, and on the row once the dialog is closed', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' })
    const inDialog = tlsFailureGuidance('agent_unreachable').message
    const onRow = tlsFailureMessage('agent_unreachable', 'halfSetUpRow')
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByText(inDialog)).toBeDefined())
    expect(screen.queryAllByText(onRow)).toHaveLength(0)

    await user.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
    await dialogGone()
    expect(hostRowLine()).toBe(onRow)
  })

  it('toasts a refused verification when the user left the page before the answer', async () => {
    const user = setupUser()
    await startVerify(user)
    let answer!: () => void
    rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
    rotateTlsRefusal = 'enrollment_already_running'
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(rotateTlsCalls).toHaveLength(1))
    cleanup()
    answer()
    await waitFor(() => expect(toasts).toEqual([{ message: ENROLLMENT_ALREADY_RUNNING_MESSAGE, severity: 'error' }]))
  })

  it('toasts a refused agent address when the user left the page before the answer', async () => {
    const user = setupUser()
    await startVerify(user)
    let answer!: () => void
    rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
    rotateTlsStartError = new TaggedServerError('invalid_input', 'The value for "agentUrl" was not accepted. Check it and try again.', 'agentUrl')
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(rotateTlsCalls).toHaveLength(1))
    cleanup()
    answer()
    await waitFor(() => expect(toasts).toEqual([{ message: 'The value for "Agent host or IP" was not accepted. Check it and try again.', severity: 'error' }]))
  })

  it('gives one instruction when the host was verified elsewhere and answers over plain HTTP', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'plaintext_confirmation_required', message: 'plain http' })
    await waitFor(() => expect(within(screen.getByRole('dialog')).queryAllByText(tlsFailureGuidance('plaintext_confirmation_required').message)).toHaveLength(1))
    expect(screen.queryByText('Use Re-run provisioning below.')).toBeNull()
  })

  it('shows no failure text on the row behind the open dialog, stored health failure included', async () => {
    const user = setupUser()
    const health = { code: 'offline', message: 'Unable to connect.' } as const
    hostsRows = [makeHost({ status: 'pending' })]
    failures[1] = health
    renderCard()
    await user.click(await screen.findByRole('button', { name: 'Finish setup of server1' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
    expect(screen.queryAllByText(health.message)).toHaveLength(0)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.9')
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' })
    await waitFor(() => expect(screen.queryAllByText(tlsFailureGuidance('agent_unreachable').message)).toHaveLength(1))
    expect(screen.queryAllByText(health.message)).toHaveLength(0)
    expect(screen.queryAllByText(hostFailureMessage(health.code))).toHaveLength(0)
  })

  it('reports a success that arrives after the dialog was closed on the row only', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    await user.keyboard('{Escape}')
    await dialogGone()

    await endEnrollment(1, { ok: true, agentUrl: 'https://10.1.1.99:9090' })
    await waitFor(() => expect(hostRowLine()).toBe(hostVerifiedMessage('https://10.1.1.99:9090')))
    expect(hostRow().queryByRole('button', { name: 'Finish setup of server1' })).toBeNull()
    expect(toasts).toEqual([])
  })

  it.each([
    ['the dashboard restarted during the verification', 'interrupted', VERIFY_INTERRUPTED_MESSAGE],
    ['the verification stopped with an error', 'errored', VERIFY_ERRORED_MESSAGE],
  ] as const)('says %s in the step, with the re-run action, and toasts nothing', async (_label, end, message) => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, end)
    const shown = await screen.findByText(message)
    expect(shown.closest('[data-slot="alert"]')).not.toBeNull()
    expect(screen.getByText('Use Re-run provisioning below.')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Re-run provisioning' }).hasAttribute('disabled')).toBe(false)
    expect(toasts).toEqual([])
  })

  it('says a certificate is already being enrolled when another run holds the host, without the re-run hint', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsRefusal = 'enrollment_already_running'
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    const shown = await screen.findByText(ENROLLMENT_ALREADY_RUNNING_MESSAGE)
    expect(shown.closest('[data-slot="alert"]')).not.toBeNull()
    expect(screen.queryByText('Use Re-run provisioning below.')).toBeNull()
    expect(enrollments).toEqual({})
  })

  it.each([
    ['is still loading', () => new Promise<HostListItem[]>(() => undefined)],
    ['cannot be loaded', () => Promise.reject(new Error('the list failed'))],
  ])('keeps showing a verification as running while the host list %s', async (_name, list) => {
    const user = setupUser()
    await startVerify(user)
    listHostsGate = list()
    listHostsGate.catch(() => undefined)
    await act(() => {
      void lastQueryClient!.resetQueries({ queryKey: inventoryKey() })
      return Promise.resolve()
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(enrollments[1]?.state).toBe('running'))
    await act(() => Promise.resolve())
    expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined()
  })

  it('toasts the refusal of a verification whose dialog was closed before the answer', async () => {
    const user = setupUser()
    await startVerify(user)
    let answer!: () => void
    rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
    rotateTlsRefusal = 'enrollment_already_running'
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await dialogGone()
    answer()
    await waitFor(() => expect(toasts).toEqual([{ message: ENROLLMENT_ALREADY_RUNNING_MESSAGE, severity: 'error' }]))
  })

  describe('when the run that holds the host ends after a refused start', () => {
    it.each([
      ['enrollment', 'enrollment_already_running', (at: string) => { enrollments[1] = { state: 'errored', at } }],
      ['update', 'update_already_running', (at: string) => { updates[1] = { state: 'errored', at } }],
    ] as const)('does not take an %s that ended before the press for the end of that run', async (_name, code, endedEarlier) => {
      const user = setupUser()
      endedEarlier(nextEnrollmentAt())
      await startVerify(user)
      rotateTlsRefusal = code
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      const refusal = hostRunRefusalMessage(code)
      await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain(refusal))
      await pushHosts()
      expect(screen.getByRole('dialog').textContent).toContain(refusal)
    })

    async function startRefused(user: TestUser) {
      await startVerify(user)
      rotateTlsRefusal = 'enrollment_already_running'
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      await screen.findByText(ENROLLMENT_ALREADY_RUNNING_MESSAGE)
      await startEnrollmentElsewhere(1)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    }

    it('closes the dialog when that run verified the host', async () => {
      const user = setupUser()
      await startRefused(user)
      await endEnrollment(1, { ok: true, agentUrl: 'https://10.1.1.99:9090' })
      await dialogGone()
      expect(within(screen.getByTestId('agent-row-server1')).getByRole('status').textContent).toBe(hostVerifiedMessage('https://10.1.1.99:9090'))
      expect(toasts).toEqual([])
    })

    it('shows that run\'s failure in place of the refusal', async () => {
      const user = setupUser()
      await startRefused(user)
      await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' })
      await screen.findByText(tlsFailureGuidance('agent_unreachable', 'ECONNREFUSED').message)
      expect(screen.queryByText(ENROLLMENT_ALREADY_RUNNING_MESSAGE)).toBeNull()
      expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
    })

    it('says an agent update holds the host, and drops the message once that update ends', async () => {
      const user = setupUser()
      await startVerify(user)
      rotateTlsRefusal = 'update_already_running'
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      const dialog = () => screen.getByRole('dialog').textContent
      const refusal = hostRunRefusalMessage('update_already_running')
      await waitFor(() => expect(dialog()).toContain(refusal))
      updates[1] = { state: 'running', at: nextEnrollmentAt() }
      await pushHosts()
      expect(dialog()).toContain(refusal)
      updates[1] = { state: 'errored', at: nextEnrollmentAt() }
      await pushHosts()
      await waitFor(() => expect(dialog()).not.toContain(refusal))
      expect(screen.getByRole('button', { name: 'Verify connection' })).toBeDefined()
    })

    it('leaves the end to the row when the dialog was closed meanwhile', async () => {
      const user = setupUser()
      await startRefused(user)
      await user.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
      await dialogGone()
      await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'ECONNREFUSED' })
      expect(toasts).toEqual([])
    })
  })

  it('stops showing a verification as running once its host is removed elsewhere', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    hostsRows = []
    await pushHosts()
    await waitFor(() => expect(screen.queryAllByRole('button', { name: 'Verifying…' })).toHaveLength(0))
    expect(screen.queryAllByText(VERIFY_KEEPS_RUNNING_MESSAGE)).toHaveLength(0)
  })

  it('maps an Unauthorized enrollment rejection to key-mismatch guidance', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'signature_invalid', message: 'the agent rejected the certificate request (Unauthorized)' })
    await waitFor(() => {
      expect(within(screen.getByRole('dialog')).getByText(/does not match this host/)).toBeDefined()
    })
    expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
  })

  it('shows the provisioning error with a re-run action when provisioning fails', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'poll_timeout', message: 'the agent did not serve the new certificate in time (connection refused)' })

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
    })
    expect(within(screen.getByRole('dialog')).getByText(/did not serve the new certificate over HTTPS in time/)).toBeDefined()
  })

  it('shows unrecognized provisioning failures with a re-run hint appended', async () => {
    const user = setupUser()
    await navigateToVerify(user)
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'unexpected_agent_response', message: 'the agent answered with something unrecognised' })
    await waitFor(() => {
      expect(screen.getByText(/Use Re-run provisioning below\./)).toBeDefined()
    })
  })

  it('drops the stale pending host and creates a new one when the name changes', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host name'))
    await user.type(screen.getByLabelText('Host name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    expect(removeHostCalls).toEqual([1])
  })

  it('a rename treats a no-longer-pending stale record as gone and still creates the renamed one', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    removeHostError = new TaggedServerError('host_not_pending', 'reworded by the server')
    await user.clear(screen.getByLabelText('Host name'))
    await user.type(screen.getByLabelText('Host name'), 'host-b')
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

  it('treats a stale pending host removed elsewhere as gone and still creates the renamed one', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    removeHostError = new TaggedServerError('host_not_found', 'reworded by the server')
    await user.clear(screen.getByLabelText('Host name'))
    await user.type(screen.getByLabelText('Host name'), 'host-b')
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
      await user.type(screen.getByLabelText('Host name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      removeHostError = new Error('remove failed: connection reset by peer')
      createPendingHostResult = Promise.resolve({
        host: makeHost({ id: 2, name: 'host-b', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-b-key' },
      })
      await user.clear(screen.getByLabelText('Host name'))
      await user.type(screen.getByLabelText('Host name'), 'host-b')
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
      await user.type(screen.getByLabelText('Host name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      createPendingHostResult = Promise.reject(new TaggedServerError('name_taken', 'A host named "host-b" already exists.', 'name'))
      createPendingHostResult.catch(() => null)
      await user.clear(screen.getByLabelText('Host name'))
      await user.type(screen.getByLabelText('Host name'), 'host-b')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(await screen.findByText('A host with this name already exists. Choose another name.')).toBeDefined()
      expect(removeHostCalls).toEqual([])

      createPendingHostResult = Promise.resolve({
        host: makeHost({ name: 'host-a', status: 'pending' }),
        publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'host-a-key' },
      })
      await user.clear(screen.getByLabelText('Host name'))
      await user.type(screen.getByLabelText('Host name'), 'host-a')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await waitForPendingHost()
      expect(createPendingHostResumeIds).toEqual([undefined, undefined, 1])
      expect(removeHostCalls).toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('a server-side status flip keeps a rename from deleting the enrolled host', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    // The worker sweep enrolled the host after the create response: the list now
    // shows healthy while the wizard still holds a pending snapshot.
    await flipHostToHealthy()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host name'))
    await user.type(screen.getByLabelText('Host name'), 'host-b')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-b' }])
    })
    expect(removeHostCalls).toEqual([])
  })

  it('a rename clears the previous host\'s provisioning error from the Verify step', async () => {
    const user = setupUser()
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'signature_invalid', message: 'the agent rejected the certificate request (Unauthorized)' })
    await waitFor(() => {
      expect(within(screen.getByRole('dialog')).getByText(/does not match this host/)).toBeDefined()
    })
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.clear(screen.getByLabelText('Host name'))
    await user.type(screen.getByLabelText('Host name'), 'host-b')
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
      expect(screen.getByRole('button', { name: 'Verify connection' }).hasAttribute('disabled')).toBe(false)
    })
  }

  it('puts an agent address the server refused under the agent host field, in the field\'s own words', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      rotateTlsStartError = new TaggedServerError('invalid_input', 'The value for "agentUrl" was not accepted. Check it and try again.', 'agentUrl')
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      const message = await screen.findByText('The value for "Agent host or IP" was not accepted. Check it and try again.')
      expect(message.closest('[data-slot="field"]')).not.toBeNull()
      expect(screen.getByLabelText('Agent host or IP').getAttribute('aria-invalid')).toBe('true')
      expect(screen.queryByText(/"agentUrl"/)).toBeNull()
      await user.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
      await dialogGone()
      expect(hostRowLine()).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('puts a refused verify with no field in the step alert, without the server text', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      rotateTlsStartError = new TaggedServerError('invalid_input', 'The value for "hostId" was not accepted. Check it and try again.', null)
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      const message = await screen.findByText('One of the values was not accepted. Check what you entered and try again.')
      expect(message.closest('[data-slot="alert"]')).not.toBeNull()
      expect(screen.queryByText(/"hostId"/)).toBeNull()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('verifies the host the wizard created, not a fixed id', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.resolve({
      host: makeHost({ id: 5, status: 'pending' }),
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    })
    hostsRows = [makeHost({ id: 5, status: 'pending' })]
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => {
      expect(rotateTlsCalls).toEqual([
        { data: { hostId: 5, agentUrl: 'http://10.1.1.99:9090' } },
      ])
    })
  })

  it('clears the previous failure while a re-run is in flight', async () => {
    const user = setupUser()
    await startVerify(user)
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await endEnrollment(1, { ok: false, code: 'poll_timeout', message: 'timed out' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined())

    await user.click(screen.getByRole('button', { name: 'Re-run provisioning' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
    expect(screen.queryAllByRole('alert').length).toBe(0)
    expect(rotateTlsCalls).toHaveLength(2)
  })

  it('drops an earlier verify failure when the next run is refused on the agent address', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      await endEnrollment(1, { ok: false, code: 'agent_unreachable', message: 'unreachable' })
      await waitFor(() => expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined())

      rotateTlsStartError = new TaggedServerError('invalid_input', 'server copy', 'agentUrl')
      await user.click(screen.getByRole('button', { name: 'Re-run provisioning' }))
      const message = await screen.findByText('The value for "Agent host or IP" was not accepted. Check it and try again.')
      expect(screen.getAllByRole('alert')).toEqual([message])
      expect(screen.queryByRole('button', { name: 'Re-run provisioning' })).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Agent host or IP')))
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('words a thrown provisioning failure for the user, without the server text', async () => {
    const user = setupUser()
    await startVerify(user)
    rotateTlsStartError = new Error('Session expired')
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => {
      expect(within(screen.getByRole('dialog')).getByText(ENROLLMENT_START_FAILED_MESSAGE)).toBeDefined()
    })
    expect(screen.queryByText('Session expired')).toBeNull()
    expect(screen.queryByText('Use Re-run provisioning below.')).toBeNull()
    expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
    expect(toasts).toEqual([])
  })

  it('leaves the dialog closed when the start request fails after it was closed, and says so on the row', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const user = setupUser()
      await startVerify(user)
      let answer!: () => void
      rotateTlsStartGate = new Promise<void>((resolve) => { answer = resolve })
      rotateTlsStartError = new Error('late throw after close')
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await dialogGone()

      await act(async () => {
        answer()
        await rotateTlsStartGate
      })
      await waitFor(() => expect(hostRowLine()).toBe(ENROLLMENT_START_FAILED_MESSAGE))
      expect(toasts).toEqual([])
      expect(errorSpy).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryAllByText('late throw after close').length).toBe(0)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('words a failed create for the user, without the server text', async () => {
    const user = setupUser()
    createPendingHostResult = Promise.reject(new Error('Host name is already taken'))
    createPendingHostResult.catch(() => null)
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'newhost')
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
    await user.type(screen.getByLabelText('Host name'), 'newhost')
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
    await user.type(screen.getByLabelText('Host name'), 'host-a')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitForPendingHost()
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(createPendingHostCalls).toEqual([{ name: 'host-a' }, { name: 'host-a' }])
    })
    expect(removeHostCalls).toEqual([])
  })
})

describe('DockerHostsCard add dialog', () => {
  const halfSetUp = (overrides?: Partial<HostListItem>) =>
    makeHost({ id: 7, name: 'newhost', agentUrl: '', agentVersion: null, agentImage: null, agentImageTag: null, status: 'pending', ...overrides })

  const dialogGone = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  async function createThroughDialog(user: TestUser) {
    createPendingHostResult = Promise.resolve({ host: halfSetUp(), publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'newhost-key' } })
    await renderWizard(user)
    await user.type(screen.getByLabelText('Host name'), 'newhost')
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
    expect(screen.getByLabelText<HTMLInputElement>('Host name').value).toBe('')
    await user.type(screen.getByLabelText('Host name'), 'other')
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

    it('opens the dialog on the Compose file step with the key that host already has', async () => {
      const user = setupUser()
      await finishSetup(user)
      await waitFor(() => expect(screen.getByTestId('step-compose').textContent).toContain('AGENT_HOST_NAME: newhost'))
      expect(createPendingHostCalls).toEqual([{ name: 'newhost' }])
      expect(createPendingHostResumeIds).toEqual([7])
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-env').textContent).toContain('newhost-key')
      expect(removeHostCalls).toEqual([])
    })

    it('verifies that host, closes the dialog once the run ends, and reports it on the row', async () => {
      const user = setupUser()
      await finishSetup(user)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      await endEnrollment(7, { ok: true, agentUrl: 'https://10.1.1.99:9090' })
      await dialogGone()
      expect(rotateTlsCalls).toEqual([{ data: { hostId: 7, agentUrl: 'http://10.1.1.99:9090' } }])
      expect(within(screen.getByTestId('agent-row-newhost')).getByRole('status').textContent).toBe(hostVerifiedMessage('https://10.1.1.99:9090'))
      expect(toasts).toEqual([])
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

  it.each([
    ['Escape', (user: TestUser) => user.keyboard('{Escape}')],
    ['a click outside', (user: TestUser) => user.click(document.querySelectorAll('[data-slot="dialog-backdrop"]')[0])],
  ])('closes on %s while a verification runs, keeps the host, and the row carries the run', async (_label, close) => {
    const user = setupUser()
    await createThroughDialog(user)
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Agent host or IP'), '10.1.1.99')
    await user.click(screen.getByRole('button', { name: 'Verify connection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Verifying…' })).toBeDefined())

    await close(user)
    await dialogGone()
    expect(removeHostCalls).toEqual([])
    await waitFor(() => expect(within(screen.getByTestId('agent-row-newhost')).getByRole('status').textContent).toBe(ENROLLMENT_RUNNING_MESSAGE))
  })
})
