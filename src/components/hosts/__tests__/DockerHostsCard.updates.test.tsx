import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { OPERATOR_DENIED_COPY } from '@/hooks/useAuth'
import { findOpenTooltip, seedSession } from '@/lib/test/session'
import { setupUser } from '@/lib/test/user-event'
import type { AgentInventoryEntry, AgentUpdateResult } from '@/lib/hosts/agent-inventory'
import { ENROLLMENT_ALREADY_RUNNING_MESSAGE, ENROLLMENT_ERRORED_MESSAGE, ENROLLMENT_RUNNING_MESSAGE, ENROLLMENT_START_FAILED_MESSAGE } from '@/lib/hosts/enrollment-feedback'
import { updateFailureMessage } from '@/lib/errors/agent-route-failure-copy'

const makeAgent = (overrides?: Partial<AgentInventoryEntry>): AgentInventoryEntry => ({
  id: 1,
  name: 'homeserver',
  agentUrl: 'http://192.168.1.10:9090',
  capabilities: { docker: true },
  pending: false,
  status: 'online',
  version: '0.2.0',
  agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
  agentImageTag: 'latest',
  agentImageDigest: 'sha256:' + 'a'.repeat(64),
  agentOutOfDate: false,
  failure: null,
  update: null,
  enrollment: null,
  checkedAt: '2026-09-25T23:00:00.000Z',
  ...overrides,
})

const noop = () => {}

const ANSWERED_AT = '2026-11-27T10:00:00.000Z'
let inventoryResponse: AgentInventoryEntry[] = []
type OpResult = import('@/data/hosts/handlers').UpdateAgentResult
const STARTED: Promise<OpResult> = Promise.resolve({ hostId: 1, at: ANSWERED_AT, healthy: true, outcome: 'started' })
let updateResult: Promise<OpResult> = STARTED
let rowResult: AgentUpdateResult = { healthy: true, outcome: 'updated' }
let offContractResult: Promise<unknown> | null = null
let updateCalls: Array<{ data: { hostId: number } }> = []
const listAgentsInventory = (): Promise<AgentInventoryEntry[]> => Promise.resolve(inventoryResponse)
const updateAgent = (data: { data: { hostId: number } }) => {
  updateCalls.push(data)
  return offContractResult ?? updateResult
}

let sseHandler: ((snapshot: { entries: AgentInventoryEntry[] }) => void) | null = null

mock.module('@/lib/mux/use-mux-channel', () => ({
  useMuxChannel: (_channel: unknown, options: { onData: (data: { entries: AgentInventoryEntry[] }) => void }) => {
    sseHandler = options.onData
    return { isConnected: true, error: null }
  },
}))

const mockShowToast = mock<(message: string, severity: string) => void>()
void mock.module('@/hooks/toastAtom', () => ({
  useToast: () => ({ showToast: mockShowToast }),
}))

let zfsNodesResponse: () => Promise<{ name: string; address: string }[]> = () => Promise.resolve([])
mock.module('@/data/zfs/functions', () => ({
  listZfsNodes: () => zfsNodesResponse(),
}))

void mock.module('@/data/stacks/functions', () => ({ listStacks: () => Promise.resolve([]) }))
void mock.module('@/hooks/useDockerInventory', () => ({ useDockerInventory: () => ({ inventory: new Map(), isConnected: true, error: null }) }))

const notUnderTest = (name: string) => () => Promise.reject(new Error(`${name} is not under test here`))
mock.module('@/data/hosts/functions', () => ({
  listAgentsInventory: () => listAgentsInventory(),
  updateAgent: (data: { data: { hostId: number } }) => updateAgent(data),
  createPendingHost: notUnderTest('createPendingHost'),
  removeHost: notUnderTest('removeHost'),
  checkHostHealth: notUnderTest('checkHostHealth'),
  updateHost: notUnderTest('updateHost'),
  getHostPublicJwk: notUnderTest('getHostPublicJwk'),
  rotateHostKeypair: notUnderTest('rotateHostKeypair'),
  rotateHostTls: notUnderTest('rotateHostTls'),
}))

beforeEach(() => {
  seedSession('admin')
})

describe('DockerHostsCard agent updates', () => {

  beforeEach(() => {
    inventoryResponse = [makeAgent(), makeAgent({ id: 2, name: 'media-server' })]
    zfsNodesResponse = () => Promise.resolve([])
    updateResult = STARTED
    rowResult = { healthy: true, outcome: 'updated', version: '0.3.0' }
    offContractResult = null
    updateCalls = []
    mockShowToast.mockClear()
  })

  function renderConnected() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
    return import('@/components/hosts/DockerHostsCard').then(({ default: DockerHostsCard }) =>
      render(
        <QueryClientProvider client={queryClient}>
          <DockerHostsCard />
        </QueryClientProvider>,
      ),
    )
  }

  async function finishUpdate() {
    await waitFor(() => expect(within(screen.getByTestId('agent-row-homeserver')).getByText('Updating the agent. This takes up to a minute.')).toBeDefined())
    const [first, ...rest] = inventoryResponse
    act(() => sseHandler!({ entries: [{ ...first, update: { state: 'done', at: '2026-11-27T10:00:40.000Z', result: rowResult } }, ...rest] }))
  }

  describe('the move-to-a-ZFS-node notice', () => {
    beforeEach(() => {
      inventoryResponse = [makeAgent({ capabilities: { docker: true, zfs: true } })]
    })

    it('waits for the ZFS node list before telling an agent to add a node', async () => {
      let answer: (nodes: { name: string; address: string }[]) => void = () => {}
      zfsNodesResponse = () => new Promise((resolve) => {
        answer = resolve
      })
      renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      expect(screen.queryByTestId('agent-zfs-moved-homeserver')).toBeNull()

      act(() => answer([]))
      expect(await screen.findByTestId('agent-zfs-moved-homeserver')).toBeDefined()
    })

    it('says nothing when the ZFS node list cannot be fetched', async () => {
      let asked = false
      zfsNodesResponse = () => {
        asked = true
        return Promise.reject(new Error('listZfsNodes failed on the server'))
      }
      renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      await waitFor(() => expect(asked).toBe(true))
      expect(screen.queryByTestId('agent-zfs-moved-homeserver')).toBeNull()
    })
  })

  it('applies a live snapshot to the rendered rows', async () => {
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())

    sseHandler!({ entries: [makeAgent({ version: '9.9.9' })] })

    await waitFor(() => expect(screen.getByText('Agent v9.9.9')).toBeDefined())
  })

  it('updates only the clicked agent and surfaces the result on that row', async () => {
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() => expect(screen.getByText('Update confirmed, agent now on v0.3.0')).toBeDefined())
    expect(updateCalls).toHaveLength(1)
    expect(updateCalls[0]).toEqual({ data: { hostId: 1 } })
    expect(screen.getByTestId('agent-row-media-server').textContent).not.toContain('Update confirmed')
  })

  it('shows a certificate start failure over the update result the row already shows', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(noop)
    try {
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
      await finishUpdate()
      await waitFor(() => expect(screen.getByText('Update confirmed, agent now on v0.3.0')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Rotate TLS on homeserver'))
      await waitFor(() => expect(within(screen.getByTestId('agent-row-homeserver')).getByText(ENROLLMENT_START_FAILED_MESSAGE)).toBeDefined())
    } finally {
      errorSpy.mockRestore()
    }
  })

  describe('when the update call fails', () => {
    const NETWORK_COPY = "Couldn't reach the dashboard. Check your connection and try again."
    const FALLBACK_COPY = "Couldn't start the update. Reload the page, then use Update agent again."
    let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>

    beforeEach(() => {
      errorSpy = spyOn(console, 'error').mockImplementation(noop)
    })

    afterEach(() => {
      errorSpy.mockRestore()
    })

    async function rejectUpdateWith(err: unknown) {
      const rejection = Promise.reject(err)
      rejection.catch(() => {}) // handled by the component on click. The pre-catch silences the floating-rejection check.
      updateResult = rejection
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    }

    function expectCopyOnRowOnly(copy: string, rawText: string) {
      expect(within(screen.getByTestId('agent-row-homeserver')).getByText(copy)).toBeDefined()
      expect(mockShowToast).not.toHaveBeenCalled()
      expect(document.body.textContent).not.toContain(rawText)
      expect(screen.getByTestId('agent-row-media-server').textContent).not.toContain(copy)
    }

    function expectLoggedOnce(err: unknown) {
      expect(errorSpy.mock.calls.filter((args) => args.includes(err))).toHaveLength(1)
    }

    it('shows the unreachable copy for a network failure and logs the error once', async () => {
      const err = new TypeError('Failed to fetch')
      await rejectUpdateWith(err)
      await screen.findByRole('status')
      expectCopyOnRowOnly(NETWORK_COPY, 'Failed to fetch')
      expectLoggedOnce(err)
    })

    // Each arrives as Start delivers a server-side throw to the browser: a plain Error carrying only the message.
    it.each([
      ['a permission denial', 'Insufficient permissions'],
      ['an expired session', 'Unauthorized'],
      ['a missing host', 'Host with id 12 not found'],
    ])('shows the fallback copy for %s, never its raw text, and logs the error once', async (_label, text) => {
      const err = new Error(text)
      await rejectUpdateWith(err)
      await screen.findByRole('status')
      expectCopyOnRowOnly(FALLBACK_COPY, text)
      expectLoggedOnce(err)
    })

    it.each([
      ['undefined', undefined],
      ['an unrelated JSON body', { message: 'Sign in to continue' }],
      ['a failure without a code', { healthy: false, message: 'Sign in to continue' }],
      ['a failure with a code this build does not know', { hostId: 1, healthy: false, code: 'code_from_a_newer_server', message: 'Sign in to continue' }],
    ])('shows the fallback copy when the call resolves to %s instead of an update result, and logs it once', async (_label, value) => {
      offContractResult = Promise.resolve(value)
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
      await screen.findByRole('status')
      expectCopyOnRowOnly(FALLBACK_COPY, 'Sign in to continue')
      expect(document.body.textContent).not.toContain(NETWORK_COPY)
      const logged = errorSpy.mock.calls.filter(
        ([first]) => first instanceof Error && 'cause' in first && first.cause === value,
      )
      expect(logged).toHaveLength(1)
    })

    it('toasts the failure when the user left the page before the answer', async () => {
      let fail: (reason: Error) => void = () => {}
      updateResult = new Promise<OpResult>((_resolve, reject) => { fail = reject })
      const view = await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
      await waitFor(() => expect(updateCalls).toHaveLength(1))
      view.unmount()
      fail(new Error('Session expired'))
      await waitFor(() => expect(mockShowToast.mock.calls).toEqual([[FALLBACK_COPY, 'error']]))
    })

    it('toasts the failure when the host left the list before the answer', async () => {
      let fail: (reason: Error) => void = () => {}
      updateResult = new Promise<OpResult>((_resolve, reject) => { fail = reject })
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
      await waitFor(() => expect(updateCalls).toHaveLength(1))
      act(() => sseHandler!({ entries: inventoryResponse.slice(1) }))
      await waitFor(() => expect(screen.queryAllByText('homeserver')).toHaveLength(0))
      fail(new Error('Host with id 1 not found'))
      await waitFor(() => expect(mockShowToast.mock.calls).toEqual([[FALLBACK_COPY, 'error']]))
    })

    it('shows the failure over a certificate question the row still carries', async () => {
      inventoryResponse = [
        makeAgent({ enrollment: { state: 'done', at: '2026-11-27T09:00:00.000Z', result: { ok: false, code: 'plaintext_confirmation_required', message: 'plain http' } } }),
        makeAgent({ id: 2, name: 'media-server' }),
      ]
      await rejectUpdateWith(new TypeError('Failed to fetch'))
      await screen.findByText(NETWORK_COPY)
      expectCopyOnRowOnly(NETWORK_COPY, 'Failed to fetch')
    })

    it('shows the fallback copy for a non-Error rejection and logs it once', async () => {
      const err = 'agent unreachable as raw string'
      await rejectUpdateWith(err)
      await screen.findByRole('status')
      expectCopyOnRowOnly(FALLBACK_COPY, err)
      expectLoggedOnce(err)
    })
  })

  it('maps a failed update result to its code copy', async () => {
    rowResult = {
      healthy: false,
      code: 'offline',
      message: 'Health check timed out after 5000ms',
    }
    await renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() =>
      expect(screen.getByText(updateFailureMessage('offline'), { exact: true })).toBeDefined(),
    )
    expect(screen.getByTestId('agent-row-media-server').textContent).not.toContain(updateFailureMessage('offline'))
    expect(mockShowToast).not.toHaveBeenCalled()
  })

  it('sends a half-set-up host that is offline to Finish setup', async () => {
    inventoryResponse = [makeAgent({ pending: true, agentUrl: '', status: 'unknown' })]
    rowResult = { healthy: false, code: 'offline', message: 'Invalid URL' }
    await renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await screen.findByText(updateFailureMessage('offline', undefined, 'halfSetUpRow'), { exact: true })
  })

  it('renders an agent route refusal by its own code where the generic sentence used to stand', async () => {
    rowResult = {
      healthy: false,
      code: 'update_in_progress',
      message: 'the guard rejected a second update',
    }
    await renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() =>
      expect(screen.getByText(/The agent started an update recently and is not accepting another yet\./)).toBeDefined(),
    )
    expect(screen.queryByText(/The agent refused the update\./)).toBeNull()
    expect(screen.getByTestId('agent-row-homeserver').textContent).not.toContain('the guard rejected a second update')
    expect(screen.getByTestId('agent-row-media-server').textContent).not.toContain('not accepting another yet')
  })

  it('keeps the generic refusal sentence and the agent detail when the refusal carries no route code', async () => {
    rowResult = {
      healthy: false,
      code: 'agent_reported_error',
      message: 'a refusal from an older agent',
    }
    await renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() =>
      expect(
        screen.getByText(
          updateFailureMessage('agent_reported_error', 'a refusal from an older agent'),
        ),
      ).toBeDefined(),
    )
  })

  it('shows an update refusal in place of the stored cause of an unreachable host', async () => {
    inventoryResponse = [
      makeAgent({
        status: 'unreachable',
        version: null,
        failure: { code: 'unreachable', message: 'stored cause 6120' },
      }),
    ]
    rowResult = {
      healthy: false,
      code: 'update_in_progress',
      message: 'the guard rejected a second update',
    }
    await renderConnected()
    await waitFor(() => expect(screen.getByText('Unreachable')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() =>
      expect(screen.getAllByText(/The agent started an update recently and is not accepting another yet\./)).toHaveLength(1),
    )
    expect(screen.queryAllByText(/^Something answered at the host URL/)).toHaveLength(0)
    expect(screen.queryAllByText('stored cause 6120')).toHaveLength(0)
    expect(screen.queryAllByText(/the guard rejected a second update/)).toHaveLength(0)
  })

  it('pins the success copy when the update is confirmed by image digest without a new version', async () => {
    rowResult = { healthy: true, outcome: 'updated' }
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() => expect(screen.getByText('Update confirmed, agent restarted on the new image')).toBeDefined())
    expect(mockShowToast).not.toHaveBeenCalled()
  })

  it('says nothing was changed when the agent already runs the latest image', async () => {
    rowResult = { healthy: true, outcome: 'already_current' }
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await finishUpdate()
    await waitFor(() => expect(screen.getByText('Already up to date. The agent runs the latest image, so nothing was changed.')).toBeDefined())
    expect(screen.queryByText(/Update (succeeded|confirmed)/)).toBeNull()
    expect(mockShowToast).not.toHaveBeenCalled()
  })

  it('treats a healthy result without an outcome as off contract', async () => {
    offContractResult = Promise.resolve({ hostId: 1, healthy: true })
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    fireEvent.click(screen.getByLabelText('Update agent on homeserver'))
    await screen.findByText("Couldn't start the update. Reload the page, then use Update agent again.")
    expect(screen.queryByText(/Update (succeeded|confirmed)/)).toBeNull()
  })

  it('blocks updates for an operator, and a click sends nothing', async () => {
    seedSession('operator')
    renderConnected()
    await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
    const user = setupUser()
    const updateButton = screen.getByLabelText('Update agent on homeserver')
    expect(updateButton.getAttribute('aria-disabled')).toBe('true')
    await user.click(updateButton)
    expect(await findOpenTooltip()).toBe(OPERATOR_DENIED_COPY)
    expect(updateCalls).toEqual([])
  })
  describe('while an update runs in the background', () => {
    const W1 = 'Updating the agent. This takes up to a minute.'
    const W3 = 'An update is already running for this host. Wait for it to finish.'
    const W4 =
      "The dashboard restarted during this update, so its result was not recorded. Check the agent's version here, then use Update agent again if it did not change."
    const W5 =
      "The update stopped with an error before its result was known. Check the agent's version here, then use Update agent again if it did not change."
    const STARTED_AT = '2026-11-27T10:00:00.000Z'
    const ENDED_AT = '2026-11-27T10:00:40.000Z'
    const running = { state: 'running' as const, at: STARTED_AT }
    const media = makeAgent({ id: 2, name: 'media-server' })
    const row = () => screen.getByTestId('agent-row-homeserver')
    const button = () => screen.getByLabelText('Update agent on homeserver')

    function pushSnapshot(...entries: AgentInventoryEntry[]) {
      act(() => sseHandler!({ entries }))
    }

    it('pins the running and restart copy', async () => {
      const { AGENT_UPDATE_RUNNING_MESSAGE, AGENT_UPDATE_INTERRUPTED_MESSAGE } = await import('@/hooks/useAgentInventory')
      expect(AGENT_UPDATE_RUNNING_MESSAGE).toBe(W1)
      expect(AGENT_UPDATE_INTERRUPTED_MESSAGE).toBe(W4)
    })

    it('shows the running message and turns the button off as soon as the update starts, then the result without a reload', async () => {
      updateResult = Promise.resolve({ hostId: 1, at: STARTED_AT, healthy: true, outcome: 'started' })
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      expect(button().hasAttribute('disabled')).toBe(true)
      expect(screen.getByTestId('agent-row-media-server').textContent).not.toContain(W1)

      pushSnapshot(makeAgent({ update: running }), media)
      expect(within(row()).getByText(W1)).toBeDefined()

      pushSnapshot(
        makeAgent({ version: '0.3.0', update: { state: 'done', at: ENDED_AT, result: { healthy: true, outcome: 'updated', version: '0.3.0' } } }),
        media,
      )
      await waitFor(() => expect(within(row()).getByText('Update confirmed, agent now on v0.3.0')).toBeDefined())
      expect(within(row()).queryByText(W1)).toBeNull()
      expect(button().hasAttribute('disabled')).toBe(false)
      expect(updateCalls).toHaveLength(1)
      expect(mockShowToast).not.toHaveBeenCalled()
    })

    it('shows the running message with the button off after a reload during the update', async () => {
      inventoryResponse = [makeAgent({ update: running }), media]
      await renderConnected()
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      expect(button().hasAttribute('disabled')).toBe(true)
      expect(screen.getByLabelText('Update agent on media-server').hasAttribute('disabled')).toBe(false)
    })

    it('shows the result in a tab that did not start the update, without a toast', async () => {
      inventoryResponse = [makeAgent({ update: running }), media]
      await renderConnected()
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      pushSnapshot(
        makeAgent({ update: { state: 'done', at: ENDED_AT, result: { healthy: false, code: 'update_interrupted', message: 'old image' } } }),
        media,
      )
      await waitFor(() =>
        expect(within(row()).getByText(updateFailureMessage('update_interrupted'))).toBeDefined(),
      )
      expect(mockShowToast).not.toHaveBeenCalled()
    })

    it('shows the row as usual after a reload once the update has ended', async () => {
      inventoryResponse = [
        makeAgent({ update: { state: 'done', at: ENDED_AT, result: { healthy: true, outcome: 'updated', version: '0.2.0' } } }),
        makeAgent({ id: 2, name: 'media-server', update: { state: 'interrupted', at: ENDED_AT } }),
      ]
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      expect(within(row()).getByText('Agent v0.2.0')).toBeDefined()
      expect(screen.queryByRole('status')).toBeNull()
      expect(button().hasAttribute('disabled')).toBe(false)
    })

    it('shows the restart message when the dashboard restarted during the update', async () => {
      inventoryResponse = [makeAgent({ update: running }), media]
      await renderConnected()
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      pushSnapshot(makeAgent({ update: { state: 'interrupted', at: ENDED_AT } }), media)
      await waitFor(() => expect(within(row()).getByText(W4)).toBeDefined())
      expect(button().hasAttribute('disabled')).toBe(false)
    })

    it('toasts the already-running refusal and shows the running update on the row, until it ends', async () => {
      updateResult = Promise.resolve({ hostId: 1, at: '2026-11-27T10:00:05.000Z', healthy: false, code: 'update_already_running' })
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      inventoryResponse = [makeAgent({ update: running }), media]
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      expect(mockShowToast.mock.calls).toEqual([[W3, 'error']])
      expect(button().hasAttribute('disabled')).toBe(true)

      pushSnapshot(makeAgent({ update: { state: 'done', at: ENDED_AT, result: { healthy: true, outcome: 'updated' } } }), media)
      await waitFor(() => expect(within(row()).getByText('Update confirmed, agent restarted on the new image')).toBeDefined())
    })

    it('names the enrollment in a toast when that is what holds the host, and shows it on the row until it ends', async () => {
      updateResult = Promise.resolve({ hostId: 1, at: '2026-11-27T10:00:05.000Z', healthy: false, code: 'enrollment_already_running' })
      void renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      const enrolling = makeAgent({ enrollment: { state: 'running', at: ANSWERED_AT } })
      inventoryResponse = [enrolling, media]
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).getByText(ENROLLMENT_RUNNING_MESSAGE)).toBeDefined())
      expect(mockShowToast.mock.calls).toEqual([[ENROLLMENT_ALREADY_RUNNING_MESSAGE, 'error']])
      await waitFor(() => expect(button().hasAttribute('disabled')).toBe(true))

      pushSnapshot(makeAgent({ enrollment: { state: 'errored', at: ENDED_AT } }), media)
      await waitFor(() => expect(within(row()).getByText(ENROLLMENT_ERRORED_MESSAGE)).toBeDefined())
      expect(button().hasAttribute('disabled')).toBe(false)
    })

    it('shows the stopped-with-an-error copy, not the restart copy, for an update that errored', async () => {
      const { AGENT_UPDATE_ERRORED_MESSAGE } = await import('@/lib/errors/agent-route-failure-copy')
      expect(AGENT_UPDATE_ERRORED_MESSAGE).toBe(W5)
      inventoryResponse = [makeAgent({ update: running }), media]
      await renderConnected()
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      pushSnapshot(makeAgent({ update: { state: 'errored', at: ENDED_AT } }), media)
      await waitFor(() => expect(within(row()).getByText(W5)).toBeDefined())
      expect(within(row()).queryByText(W4)).toBeNull()
      expect(button().hasAttribute('disabled')).toBe(false)
    })

    it('shows a failed update on the row when its result arrives before the answer to the click', async () => {
      let answer: (value: OpResult) => void = () => {}
      updateResult = new Promise<OpResult>((resolve) => { answer = resolve })
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(button())
      const failed = makeAgent({ update: { state: 'errored', at: ENDED_AT } })
      pushSnapshot(failed, media)
      await act(async () => answer({ hostId: 1, at: STARTED_AT, healthy: true, outcome: 'started' }))
      await waitFor(() => expect(button().hasAttribute('disabled')).toBe(false))
      expect(within(row()).getByText(W5)).toBeDefined()
      expect(mockShowToast).not.toHaveBeenCalled()
    })

    it('clears the last red certificate result as soon as Update is clicked', async () => {
      updateResult = new Promise<OpResult>(() => {})
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      pushSnapshot(makeAgent({ enrollment: { state: 'errored', at: ENDED_AT } }), media)
      await waitFor(() => expect(within(row()).getByText(ENROLLMENT_ERRORED_MESSAGE)).toBeDefined())
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).queryAllByRole('status')).toHaveLength(0))
    })

    it('clears the previous result from the row as soon as Update is clicked', async () => {
      let answer: (value: OpResult) => void = () => {}
      updateResult = new Promise<OpResult>((resolve) => { answer = resolve })
      inventoryResponse = [makeAgent({ update: running }), media]
      await renderConnected()
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      pushSnapshot(makeAgent({ update: { state: 'done', at: ENDED_AT, result: { healthy: true, outcome: 'already_current' } } }), media)
      const previous = 'Already up to date. The agent runs the latest image, so nothing was changed.'
      await waitFor(() => expect(within(row()).getByText(previous)).toBeDefined())
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).queryByText(previous)).toBeNull())
      expect(button().hasAttribute('disabled')).toBe(true)
      await act(async () => answer({ hostId: 1, at: '2026-11-27T10:05:00.000Z', healthy: true, outcome: 'started' }))
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
    })

    it('shows a failed update on the row, without a toast, in the tab that started it', async () => {
      updateResult = Promise.resolve({ hostId: 1, at: STARTED_AT, healthy: true, outcome: 'started' })
      await renderConnected()
      await waitFor(() => expect(screen.getByText('homeserver')).toBeDefined())
      fireEvent.click(button())
      await waitFor(() => expect(within(row()).getByText(W1)).toBeDefined())
      const failed = makeAgent({
        update: { state: 'done', at: ENDED_AT, result: { healthy: false, code: 'agent_did_not_restart', message: 'Agent did not restart after update' } },
      })
      const copy = updateFailureMessage('agent_did_not_restart')
      pushSnapshot(failed, media)
      await waitFor(() => expect(within(row()).getByText(copy)).toBeDefined())
      expect(mockShowToast).not.toHaveBeenCalled()
    })
  })
})
