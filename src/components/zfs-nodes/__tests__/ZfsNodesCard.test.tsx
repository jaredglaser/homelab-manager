import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { VIEWER_DENIED_COPY } from '@/hooks/useAuth'
import { findOpenTooltip, seedSession } from '@/lib/test/session'
import { withSlowFade } from '@/lib/test/slow-fade'
import { setupUser } from '@/lib/test/user-event'
import type { ZfsNodeSummary, ZfsNoticePlace } from '@/lib/zfs/node-state'
import { connectedMessage, formatNoticeTime, hostKeyConfirmPrompt, hostKeyWhereToFind, setupScriptIntro, zfsNodeNotice } from '@/lib/zfs/node-state'
import { buildRemovalCommands } from '@/lib/zfs/node-setup-script'
import { WRAP_LINES_LABEL } from '@/components/shared/CodeBlock'
import { DEFAULT_SETTINGS } from '@/hooks/settingsAtom'
import { zfsNodeFormSchema, type ZfsNodeFormValues } from '@/data/zfs/schemas'
import { removalFailureMessage, valueRejectedMessage } from '@/lib/errors/server-fn-error-copy'
import type { CreateZfsNodeResult, ScanZfsNodeResult, VerifyZfsNodeResult } from '@/data/zfs/handlers'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'

const FINGERPRINT = 'SHA256:96sjJIA4izdxRnnHp5TcRvboMBPu3SZeyP7fywlMOgQ'
const lastData = new Date(2026, 10, 27, 10, 42).getTime()
const NAME_TAKEN = 'A ZFS node with this name already exists. Pick another name.'
const NODE_REMOVED = 'This node was removed. Close this window and add it again.'
const UNREACHABLE = noticeText({ name: 'pve1', port: 22, state: 'unreachable', lastSuccessAt: null })
const CHECK_FAILED = "Couldn't check the node. Reload the page and try again."

function noticeText(node: Pick<ZfsNodeSummary, 'name' | 'port' | 'state' | 'lastSuccessAt'>, place: ZfsNoticePlace = 'hosts-row'): string {
  const notice = zfsNodeNotice(node, (ms) => formatNoticeTime(ms, DEFAULT_SETTINGS.general.use12HourTime), place)
  return (notice ?? '').replaceAll('`', '')
}

function formMessage(field: keyof ZfsNodeFormValues, value: string): string {
  const values: ZfsNodeFormValues = { name: 'pve1', address: 'pve1.lan', port: '22', allowedFrom: '', [field]: value }
  const message = zfsNodeFormSchema.safeParse(values).error?.issues.find((issue) => issue.path[0] === field)?.message
  if (message === undefined) throw new Error(`The form schema accepts ${field} ${JSON.stringify(value)}`)
  return message
}

const dialogContent = () => document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!
const currentStep = () => document.querySelector('[aria-current="step"] [data-slot="stepper-label"]')?.textContent

function expectHostKeyLayout(confirm: HTMLElement, name: string) {
  const parts = [...confirm.children].map((child) => child.textContent)
  expect(parts).toEqual([hostKeyConfirmPrompt(name), FINGERPRINT, hostKeyWhereToFind(name).replaceAll('`', '')])
  expect(within(confirm).getByTestId('zfs-host-key-fingerprint').textContent).toBe(FINGERPRINT)
  const command = 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'
  expect(within(confirm).getByText(command).tagName).toBe('CODE')
  expect(within(confirm).getByLabelText(`Copy ${command}`)).toBeDefined()
}

function makeNode(overrides: Partial<ZfsNodeSummary> = {}): ZfsNodeSummary {
  return {
    id: 1,
    name: 'pve1',
    address: '192.168.1.10',
    port: 22,
    allowedFrom: null,
    state: 'ok',
    hostKeyFingerprint: FINGERPRINT,
    seenHostKeyFingerprint: null,
    lastSuccessAt: lastData,
    ...overrides,
  }
}

let nodes: ZfsNodeSummary[] = []
let setupScriptGone = false
let createResult: CreateZfsNodeResult
let scanResult: ScanZfsNodeResult
let confirmResult: VerifyZfsNodeResult
let verifyResult: VerifyZfsNodeResult
const calls: { fn: string; data: unknown }[] = []
const failing = new Set<string>()
const hanging = new Set<string>()
const refusals = new Map<string, Error>()
const record = <T,>(fn: string, value: () => T) => (args?: { data?: unknown }) => {
  calls.push({ fn, data: args?.data })
  const refusal = refusals.get(fn)
  if (refusal) return Promise.reject(refusal)
  if (failing.has(fn)) return Promise.reject(new Error(`${fn} failed on the server`))
  if (hanging.has(fn)) return new Promise<T>(() => {})
  return Promise.resolve(value())
}

mock.module('@/data/zfs/functions', () => ({
  listZfsNodes: record('listZfsNodes', () => nodes),
  createZfsNode: record('createZfsNode', () => createResult),
  scanZfsNodeHostKey: record('scanZfsNodeHostKey', () => scanResult),
  confirmZfsNodeHostKey: record('confirmZfsNodeHostKey', () => confirmResult),
  verifyZfsNode: record('verifyZfsNode', () => verifyResult),
  removeZfsNode: record('removeZfsNode', () => ({ removed: true })),
  getZfsNodeSetupScript: record('getZfsNodeSetupScript', () => (setupScriptGone ? null : { setupScript: '#!/bin/sh\necho stored script\n' })),
}))

const showToast = mock<(message: string, severity: string) => void>()
mock.module('@/hooks/toastAtom', () => ({ useToast: () => ({ showToast }) }))

async function renderCard() {
  const { default: ZfsNodesCard } = await import('@/components/zfs-nodes/ZfsNodesCard')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rendered = render(
    <QueryClientProvider client={client}>
      <ZfsNodesCard />
    </QueryClientProvider>,
  )
  const poll = () => client.refetchQueries({ queryKey: ['zfs-nodes'] })
  return { ...rendered, poll }
}

beforeEach(() => {
  seedSession('admin')
  nodes = []
  setupScriptGone = false
  calls.length = 0
  failing.clear()
  hanging.clear()
  refusals.clear()
  showToast.mockClear()
  createResult = { ok: true, node: makeNode({ state: 'pending', hostKeyFingerprint: null, lastSuccessAt: null }), setupScript: '#!/bin/sh\necho setup\n' }
  scanResult = { ok: true, fingerprint: FINGERPRINT, confirmed: false }
  confirmResult = { ok: true, pools: ['rpool', 'tank'] }
  verifyResult = { ok: true, pools: ['rpool', 'tank'] }
})

describe('ZfsNodesCard', () => {
  it('shows each state notice on its node row', async () => {
    nodes = [
      makeNode({ state: 'unreachable' }),
      makeNode({ id: 2, name: 'pve2', state: 'host_key_changed', seenHostKeyFingerprint: 'SHA256:new' }),
      makeNode({ id: 3, name: 'pve3', state: 'key_refused' }),
      makeNode({ id: 4, name: 'pve4', state: 'ok' }),
      makeNode({ id: 5, name: 'pve5', state: 'key_refused', lastSuccessAt: null }),
    ]
    await renderCard()
    await screen.findByTestId('zfs-node-notice-pve1')
    for (const node of nodes.filter((shown) => shown.state !== 'ok')) {
      expect(screen.getByTestId(`zfs-node-notice-${node.name}`).textContent).toBe(noticeText(node))
    }
    expect(screen.queryByTestId('zfs-node-notice-pve4')).toBeNull()
    expect(screen.getByLabelText('Confirm host key of pve2')).toBeDefined()
    expect(screen.queryByLabelText('Confirm host key of pve4')).toBeNull()
  })

  it('shows an IPv6 address in brackets before its port, and a host name without them', async () => {
    nodes = [makeNode({ address: 'fd00::5' }), makeNode({ id: 2, name: 'pve2', address: 'pve2.lan', port: 2222 })]
    await renderCard()
    expect(await screen.findByText('[fd00::5]:22')).toBeDefined()
    expect(screen.getByText('pve2.lan:2222')).toBeDefined()
  })

  it('marks a node on OpenZFS 2.2 or older with its own badge and notice', async () => {
    nodes = [makeNode({ state: 'openzfs_too_old', lastSuccessAt: null })]
    await renderCard()
    expect((await screen.findByTestId('zfs-node-notice-pve1')).textContent).toBe(noticeText(nodes[0]))
    expect(screen.getByText('OpenZFS too old')).toBeDefined()
  })

  it('walks through adding a node: details, setup script, host key confirm, connected', async () => {
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    const labels = Array.from(document.querySelectorAll('[data-slot="stepper-label"]'), (label) => label.textContent)
    expect(labels).toEqual(['Node', 'Setup script', 'Connect'])
    expect(currentStep()).toBe('Node')
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined()
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), '192.168.1.10')
    await user.type(screen.getByLabelText('Worker address (optional)'), '192.168.1.5')
    await user.click(screen.getByText('Next'))

    expect((await screen.findByTestId('zfs-setup-intro')).textContent).toBe(setupScriptIntro('pve1'))
    expect(currentStep()).toBe('Setup script')
    expect(screen.getByTestId('zfs-setup-script').textContent).toBe('#!/bin/sh\necho setup\n')
    expect(dialogContent().className).toContain('w-fit')
    expect(calls.find((call) => call.fn === 'createZfsNode')?.data).toEqual({ name: 'pve1', address: '192.168.1.10', port: 22, allowedFrom: '192.168.1.5' })

    await user.click(screen.getByText('I ran it, connect'))
    expectHostKeyLayout(await screen.findByTestId('zfs-host-key-confirm'), 'pve1')
    expect(currentStep()).toBe('Connect')
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined()
    expect(dialogContent().className).toContain('max-w-2xl')
    expect(dialogContent().className).not.toContain('w-fit')
    await user.click(screen.getByText('Confirm'))
    expect((await screen.findByTestId('zfs-node-connected')).textContent).toBe(connectedMessage('pve1', ['rpool', 'tank']))
    expect(calls.find((call) => call.fn === 'confirmZfsNodeHostKey')?.data).toEqual({ id: 1, fingerprint: FINGERPRINT })
  })

  it('puts a taken name under the name field, focuses it, and stays on the form', async () => {
    createResult = { ok: false, code: 'name_taken' }
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    expect((await screen.findByRole('alert')).textContent).toBe(NAME_TAKEN)
    const name = screen.getByLabelText('Name')
    expect(name.getAttribute('aria-invalid')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(name))
    expect(screen.queryByTestId('zfs-setup-intro')).toBeNull()
  })

  it('keeps Next on with the form empty, and pressing it shows each message, focuses the first and sends nothing', async () => {
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.clear(screen.getByLabelText('SSH port'))
    const next = screen.getByText('Next').closest('button')!
    expect(next.hasAttribute('disabled')).toBe(false)
    await user.click(next)
    await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
      formMessage('name', ''),
      formMessage('address', ''),
      formMessage('port', ''),
    ]))
    for (const label of ['Name', 'Address', 'SSH port']) expect(screen.getByLabelText(label).getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
    expect(calls.some((call) => call.fn === 'createZfsNode')).toBe(false)
  })

  it.each([
    ['Name', 'name', 'pve 1'],
    ['Name', 'name', 'x'.repeat(101)],
    ['Address', 'address', 'http://pve1'],
    ['SSH port', 'port', '70000'],
    ['SSH port', 'port', '2.5'],
    ['Worker address (optional)', 'allowedFrom', '10.0.0.1 10.0.0.2'],
  ] as const)("shows the form schema's message for %s %p on leaving the field", async (label, key, value) => {
    const message = formMessage(key, value)
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    const field = screen.getByLabelText(label)
    await user.clear(field)
    await user.type(field, value)
    await user.tab()
    await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toBe(message)
  })

  it('puts a value the server refused under its field, by its label', async () => {
    refusals.set('createZfsNode', new TaggedServerError('invalid_input', 'address: bad', 'address'))
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    expect((await screen.findByRole('alert')).textContent).toBe(valueRejectedMessage('Address'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Address')))
  })

  it.each(['key_refused', 'influxdb_missing', 'unreachable'] as const)('shows the %s failure on the verify step, without a last-data line', async (failure) => {
    confirmResult = { ok: false, failure, fingerprint: null }
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    await user.click(await screen.findByText('Confirm'))
    expect((await screen.findByTestId('zfs-node-verify-failure')).textContent).toBe(noticeText({ name: 'pve1', port: 22, state: failure, lastSuccessAt: null }, 'dialog'))
  })

  it('goes Back from a failed connect to the same setup script, and offers no Back on a node opened from its row', async () => {
    scanResult = { ok: false, failure: 'no_ed25519_key' }
    nodes = [makeNode({ state: 'pending', hostKeyFingerprint: null, lastSuccessAt: null })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve2')
    await user.type(screen.getByLabelText('Address'), 'pve2.lan')
    await user.click(screen.getByText('Next'))
    const script = (await screen.findByTestId('zfs-setup-script')).textContent
    await user.click(screen.getByText('I ran it, connect'))
    await screen.findByTestId('zfs-node-verify-failure')
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect((await screen.findByTestId('zfs-setup-script')).textContent).toBe(script)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.click(await screen.findByLabelText('Confirm host key of pve1'))
    await screen.findByTestId('zfs-node-verify-failure')
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })

  it('keeps Back, Close and Connect in the row, disabled, while it connects', async () => {
    hanging.add('scanZfsNodeHostKey')
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    await waitFor(() => {
      for (const name of ['Back', 'Close', 'Connect']) expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true)
    })
  })

  it.each([
    ['Try again', 'scanZfsNodeHostKey'],
    ['Confirm', 'confirmZfsNodeHostKey'],
  ])('keeps %s in the row, disabled, while its call runs', async (label, fn) => {
    if (label === 'Try again') scanResult = { ok: false, failure: 'unreachable' }
    nodes = [makeNode({ state: 'pending', hostKeyFingerprint: null, lastSuccessAt: null })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Confirm host key of pve1'))
    const button = await screen.findByRole<HTMLButtonElement>('button', { name: label })
    hanging.add(fn)
    await user.click(button)
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: label }).disabled).toBe(true))
  })

  async function openConfirmStep() {
    const view = await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    await screen.findByText('Confirm')
    return { ...view, user }
  }

  async function failFirstCheck() {
    const view = await openConfirmStep()
    await view.user.click(screen.getByText('Confirm'))
    return view
  }

  it('says the node is connected once the worker reads it after a failed first check, and keeps saying so', async () => {
    confirmResult = { ok: false, failure: 'timeout', fingerprint: null }
    nodes = [makeNode({ state: 'timeout', lastSuccessAt: null })]
    const { poll, user } = await failFirstCheck()
    await screen.findByTestId('zfs-node-verify-failure')
    await poll()
    expect(screen.getByTestId('zfs-node-verify-failure')).toBeDefined()

    nodes = [makeNode({ state: 'ok' })]
    await poll()
    expect((await screen.findByTestId('zfs-node-connected')).textContent).toBe(connectedMessage('pve1', null))
    expect(screen.queryByTestId('zfs-node-verify-failure')).toBeNull()

    nodes = [makeNode({ state: 'unreachable' })]
    await poll()
    await screen.findByTestId('zfs-node-notice-pve1')
    expect(screen.getByTestId('zfs-node-connected')).toBeDefined()
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByTestId('zfs-node-connected')).toBeNull())
  })

  it('says the node is connected once the worker reads it after the call for the first check broke off', async () => {
    failing.add('confirmZfsNodeHostKey')
    nodes = [makeNode({ state: 'pending', lastSuccessAt: null })]
    const { poll } = await failFirstCheck()
    expect((await screen.findByRole('alert')).textContent).toBe(CHECK_FAILED)

    nodes = [makeNode({ state: 'ok' })]
    await poll()
    await screen.findByTestId('zfs-node-connected')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the warning of a failed first check while the list still holds a read from before it', async () => {
    confirmResult = { ok: false, failure: 'timeout', fingerprint: null }
    nodes = [makeNode({ state: 'ok' })]
    const { user } = await openConfirmStep()
    hanging.add('listZfsNodes')
    await user.click(screen.getByText('Confirm'))
    await screen.findByTestId('zfs-node-verify-failure')
    expect(screen.queryByTestId('zfs-node-connected')).toBeNull()
  })

  it('shows the command in a connect-step failure as code the user can copy', async () => {
    scanResult = { ok: false, failure: 'no_ed25519_key' }
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    const failure = await screen.findByTestId('zfs-node-verify-failure')
    expect(failure.textContent).toBe(noticeText({ name: 'pve1', port: 22, state: 'no_ed25519_key', lastSuccessAt: null }))
    expect(within(failure).getByText('ssh-keygen -A').tagName).toBe('CODE')
    expect(within(failure).getByLabelText('Copy ssh-keygen -A')).toBeDefined()
  })

  it('confirms a changed host key from the node row with a fresh read of the key', async () => {
    nodes = [makeNode({ state: 'host_key_changed', seenHostKeyFingerprint: 'SHA256:stale' })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Confirm host key of pve1'))
    expectHostKeyLayout(await screen.findByTestId('zfs-host-key-confirm'), 'pve1')
    await user.click(screen.getByText('Confirm'))
    expect(await screen.findByTestId('zfs-node-connected')).toBeDefined()
    expect(calls.filter((call) => call.fn === 'scanZfsNodeHostKey')).toHaveLength(1)
  })

  it('shows the same host key layout and command when a pending node is confirmed from its row', async () => {
    nodes = [makeNode({ state: 'pending', hostKeyFingerprint: null, lastSuccessAt: null })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Confirm host key of pve1'))
    expectHostKeyLayout(await screen.findByTestId('zfs-host-key-confirm'), 'pve1')
    expect(dialogContent().className).toContain('max-w-2xl')
    expect(document.querySelector('[data-slot="stepper"]')).toBeNull()
  })

  it('keeps its title and shows no stepper while the Confirm key dialog fades out', async () => {
    nodes = [makeNode({ state: 'pending', hostKeyFingerprint: null, lastSuccessAt: null })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Confirm host key of pve1'))
    await screen.findByTestId('zfs-host-key-confirm')
    const popup = dialogContent()
    const title = () => popup.querySelector('[data-slot="dialog-title"]')?.textContent
    expect(title()).toBe("Confirm pve1's host key")
    await withSlowFade(async (fadedOut) => {
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(popup.hasAttribute('data-closed')).toBe(true))
      expect(title()).toBe("Confirm pve1's host key")
      expect(popup.querySelector('[data-slot="stepper"]')).toBeNull()
      fadedOut()
      await waitFor(() => expect(document.contains(popup)).toBe(false))
    })
  })

  it('copies exactly the setup script the box shows', async () => {
    await renderCard()
    const user = setupUser()
    const writeText = mock(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true })
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), '192.168.1.10')
    await user.click(screen.getByText('Next'))
    const script = await screen.findByTestId('zfs-setup-script')
    await user.click(screen.getByRole('button', { name: 'Copy setup script' }))
    expect(writeText).toHaveBeenCalledWith(script.textContent)
    expect(script.textContent).toBe(createResult.ok ? createResult.setupScript : '')
  })

  it('starts the wrap switch off each time the setup script is shown, in both dialogs', async () => {
    nodes = [makeNode({ state: 'key_refused' })]
    await renderCard()
    const user = setupUser()
    const wrapSwitch = () => screen.getByRole('button', { name: WRAP_LINES_LABEL })
    for (let round = 0; round < 2; round++) {
      await user.click(await screen.findByLabelText('Show setup script for pve1'))
      await screen.findByTestId('zfs-setup-script')
      expect(dialogContent().className).toContain('w-fit')
      expect(wrapSwitch().getAttribute('aria-pressed')).toBe('false')
      await user.click(wrapSwitch())
      expect(wrapSwitch().getAttribute('aria-pressed')).toBe('true')
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByTestId('zfs-setup-script')).toBeNull())
    }
    for (let round = 0; round < 2; round++) {
      await user.click(screen.getByText('Add ZFS node'))
      await user.type(screen.getByLabelText('Name'), 'pve9')
      await user.type(screen.getByLabelText('Address'), '192.168.1.19')
      await user.click(screen.getByText('Next'))
      await screen.findByTestId('zfs-setup-script')
      expect(wrapSwitch().getAttribute('aria-pressed')).toBe('false')
      await user.click(wrapSwitch())
      expect(wrapSwitch().getAttribute('aria-pressed')).toBe('true')
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByTestId('zfs-setup-script')).toBeNull())
    }
  })

  it.each([
    ['the same failure, with last data', 'unreachable', lastData],
    ['the same failure, with no data yet', 'unreachable', null],
    ['a new failure, with last data', 'key_refused', lastData],
  ] as const)('shows a failed Check as the one line of the row: %s', async (_label, failure, lastSuccessAt) => {
    nodes = [makeNode({ state: 'unreachable', lastSuccessAt })]
    verifyResult = { ok: false, failure, fingerprint: null }
    await renderCard()
    const user = setupUser()
    expect((await screen.findByTestId('zfs-node-notice-pve1')).textContent).toBe(noticeText(nodes[0]))
    await user.click(screen.getByLabelText('Check pve1 again'))
    const row = screen.getByTestId('zfs-node-row-pve1')
    expect((await within(row).findByRole('status')).textContent).toBe(noticeText(makeNode({ state: failure, lastSuccessAt })))
    expect(screen.queryByTestId('zfs-node-notice-pve1')).toBeNull()
  })

  it('shows the result of a second Check in place of the first', async () => {
    nodes = [makeNode({ state: 'unreachable' })]
    await renderCard()
    const user = setupUser()
    const statusText = () => within(screen.getByTestId('zfs-node-row-pve1')).getByRole('status').textContent
    await screen.findByText('Unreachable')
    for (const failure of ['unreachable', 'key_refused'] as const) {
      verifyResult = { ok: false, failure, fingerprint: null }
      await user.click(screen.getByLabelText('Check pve1 again'))
      await waitFor(() => expect(statusText()).toBe(noticeText(makeNode({ state: failure }))))
    }
    verifyResult = { ok: true, pools: ['tank'] }
    await user.click(screen.getByLabelText('Check pve1 again'))
    await waitFor(() => expect(statusText()).toBe(connectedMessage('pve1', ['tank'])))
  })

  it('opens empty again after a node was added, and ends the connect step with Done alone', async () => {
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), '192.168.1.40')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    await user.click(await screen.findByText('Confirm'))
    await screen.findByTestId('zfs-node-connected')
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByTestId('zfs-node-connected')).toBeNull())

    await user.click(screen.getByText('Add ZFS node'))
    expect((await screen.findByLabelText('Name') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Address') as HTMLInputElement).value).toBe('')
  })

  it('opens without the last refusal after a taken name and Close', async () => {
    createResult = { ok: false, code: 'name_taken' }
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await screen.findByText(NAME_TAKEN)
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull())

    await user.click(screen.getByText('Add ZFS node'))
    const name = await screen.findByLabelText('Name') as HTMLInputElement
    expect(name.value).toBe('')
    expect(name.getAttribute('aria-invalid')).not.toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops a Check result once the node moves to another state, and keeps it while the state holds', async () => {
    nodes = [makeNode({ state: 'unreachable' })]
    verifyResult = { ok: false, failure: 'unreachable', fingerprint: null }
    const { poll } = await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Check pve1 again'))
    const row = screen.getByTestId('zfs-node-row-pve1')
    expect((await within(row).findByRole('status')).textContent).toBe(noticeText(makeNode({ state: 'unreachable' })))

    const rowText = () => screen.getByTestId('zfs-node-row-pve1').textContent
    const statusLine = () => within(screen.getByTestId('zfs-node-row-pve1')).queryByRole('status')

    await waitFor(() => expect(calls.filter((call) => call.fn === 'listZfsNodes')).toHaveLength(2))
    await poll()
    expect(statusLine()?.textContent).toBe(noticeText(makeNode({ state: 'unreachable' })))

    nodes = [makeNode({ state: 'ok' })]
    await poll()
    await waitFor(() => expect(rowText()).toContain('Connected'))
    expect(statusLine()).toBeNull()

    nodes = [makeNode({ state: 'unreachable' })]
    await poll()
    await waitFor(() => expect(rowText()).toContain('Unreachable'))
    expect(statusLine()).toBeNull()
  })

  it('drops a failed Check result once the node shows a read newer than the check, even with its state unchanged', async () => {
    nodes = [makeNode({ state: 'ok' })]
    verifyResult = { ok: false, failure: 'unreachable', fingerprint: null }
    const { poll } = await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Check pve1 again'))
    const statusLine = () => within(screen.getByTestId('zfs-node-row-pve1')).queryByRole('status')
    expect((await within(screen.getByTestId('zfs-node-row-pve1')).findByRole('status')).textContent).toBe(UNREACHABLE)
    await waitFor(() => expect(calls.filter((call) => call.fn === 'listZfsNodes')).toHaveLength(2))
    await poll()
    expect(statusLine()?.textContent).toBe(UNREACHABLE)

    nodes = [makeNode({ state: 'ok', lastSuccessAt: lastData + 5_000 })]
    await poll()
    await waitFor(() => expect(statusLine()?.textContent).toBeUndefined())
    expect(screen.getByTestId('zfs-node-row-pve1').textContent).toContain('Connected')
  })

  it('keeps a Check result that changed the node, by the state the list shows after the check, until the node changes again', async () => {
    nodes = [makeNode({ state: 'unreachable' })]
    const { poll } = await renderCard()
    await screen.findByText('Unreachable')
    nodes = [makeNode({ state: 'ok' })]
    const user = setupUser()
    await user.click(screen.getByLabelText('Check pve1 again'))
    const statusLine = () => within(screen.getByTestId('zfs-node-row-pve1')).queryByRole('status')
    await waitFor(() => expect(screen.getByTestId('zfs-node-row-pve1').textContent).toContain('Connected'))
    expect(statusLine()?.textContent).toBe(connectedMessage('pve1', ['rpool', 'tank']))
    await poll()
    expect(statusLine()?.textContent).toBe(connectedMessage('pve1', ['rpool', 'tank']))

    nodes = [makeNode({ state: 'unreachable' })]
    await poll()
    await waitFor(() => expect(statusLine()?.textContent).toBeUndefined())
  })

  it('settles the Check button with the check, while the node list is still refreshing', async () => {
    nodes = [makeNode({ state: 'unreachable' })]
    verifyResult = { ok: false, failure: 'unreachable', fingerprint: null }
    await renderCard()
    const check = await screen.findByLabelText('Check pve1 again')
    hanging.add('listZfsNodes')
    const user = setupUser()
    await user.click(check)
    expect((await within(screen.getByTestId('zfs-node-row-pve1')).findByRole('status')).textContent).toBe(noticeText(nodes[0]))
    await waitFor(() => expect((screen.getByLabelText('Check pve1 again') as HTMLButtonElement).disabled).toBe(false))
    expect(calls.filter((call) => call.fn === 'listZfsNodes')).toHaveLength(2)
  })

  it('lets an operator check a node again', async () => {
    seedSession('operator')
    nodes = [makeNode()]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Check pve1 again'))
    await waitFor(() => expect(calls.map((call) => call.fn)).toContain('verifyZfsNode'))
  })

  it('says the node was removed when its setup script is asked for after it is gone', async () => {
    nodes = [makeNode({ state: 'key_refused' })]
    setupScriptGone = true
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Show setup script for pve1'))
    expect((await screen.findByRole('alert')).textContent).toBe(NODE_REMOVED)
  })

  it('keeps the rows and says the list may be out of date when a refresh fails', async () => {
    nodes = [makeNode()]
    const { poll } = await renderCard()
    expect(await screen.findByTestId('zfs-node-row-pve1')).toBeDefined()
    failing.add('listZfsNodes')
    await poll().catch(() => undefined)
    expect((await screen.findByRole('alert')).textContent).toBe(
      "Couldn't refresh the ZFS node list, so it may be out of date. It refreshes again once the server answers.",
    )
    expect(screen.getByTestId('zfs-node-row-pve1')).toBeDefined()
  })

  it('shows the stored setup script again', async () => {
    nodes = [makeNode({ state: 'key_refused' })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Show setup script for pve1'))
    expect((await screen.findByTestId('zfs-setup-script')).textContent).toBe('#!/bin/sh\necho stored script\n')
  })

  it('removes a node after a confirm that says what happens to it', async () => {
    nodes = [makeNode()]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Remove pve1'))
    expect(screen.getByRole('alertdialog', { name: 'Remove ZFS node' })).toBeDefined()
    expect(screen.getByText("Remove pve1? Collection stops at once and its stored history is kept. To remove the app's access from the node as well, run these commands there as root after the removal:")).toBeDefined()
    expect(screen.getByTestId('zfs-removal-commands').textContent).toBe(buildRemovalCommands())
    const writeText = mock(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true })
    await user.click(screen.getByRole('button', { name: 'Copy removal commands' }))
    expect(writeText).toHaveBeenCalledWith(buildRemovalCommands())
    await user.click(screen.getByText('Remove'))
    await waitFor(() => expect(calls.some((call) => call.fn === 'removeZfsNode')).toBe(true))
    expect(calls.find((call) => call.fn === 'removeZfsNode')?.data).toEqual({ id: 1 })
  })

  it('keeps the removal commands on screen after the node is gone, until Close', async () => {
    nodes = [makeNode()]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Remove pve1'))
    nodes = []
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText("pve1 was removed. To remove the app's access from the node as well, run these commands there as root:")).toBeDefined()
    await screen.findByText('No ZFS nodes yet. Add one to read its pools over SSH.')
    expect(screen.getByTestId('zfs-removal-commands').textContent).toBe(buildRemovalCommands())
    expect(within(screen.getByRole('alertdialog')).queryByRole('button', { name: 'Cancel' })).toBeNull()
    const close = screen.getByRole('button', { name: 'Close' })
    expect(document.activeElement).toBe(close)
    await user.click(close)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(calls.filter((call) => call.fn === 'removeZfsNode')).toHaveLength(1)
  })

  it('lets a viewer read the nodes but not add, confirm or remove them', async () => {
    seedSession('viewer')
    nodes = [makeNode({ state: 'host_key_changed' })]
    await renderCard()
    const user = setupUser()
    expect(await screen.findByTestId('zfs-node-notice-pve1')).toBeDefined()
    for (const label of ['Confirm host key of pve1', 'Show setup script for pve1', 'Check pve1 again', 'Remove pve1']) {
      expect(screen.getByLabelText(label).getAttribute('aria-disabled')).toBe('true')
    }
    await user.click(screen.getByLabelText('Remove pve1'))
    expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY)
    expect(calls.map((call) => call.fn)).toEqual(['listZfsNodes'])
  })

  it('shows the list failure and the empty state in words the user can act on', async () => {
    failing.add('listZfsNodes')
    const { unmount } = await renderCard()
    expect(await screen.findByText('The ZFS node list could not be fetched. Check the server logs and reload the page.')).toBeDefined()
    unmount()
    failing.clear()
    await renderCard()
    expect(await screen.findByText('No ZFS nodes yet. Add one to read its pools over SSH.')).toBeDefined()
  })

  it('says the node could not be added when the add call fails', async () => {
    failing.add('createZfsNode')
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't add the node. Reload the page and try again.")
  })

  it('says the node could not be checked when the connect call fails, and offers to try again', async () => {
    failing.add('scanZfsNodeHostKey')
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    expect((await screen.findByRole('alert')).textContent).toBe(CHECK_FAILED)
    expect(screen.getByText('Try again')).toBeDefined()
  })

  it('says the node was removed when the connect step finds it gone', async () => {
    scanResult = { ok: false, failure: 'not_found' }
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByText('Add ZFS node'))
    await user.type(screen.getByLabelText('Name'), 'pve1')
    await user.type(screen.getByLabelText('Address'), 'pve1.lan')
    await user.click(screen.getByText('Next'))
    await user.click(await screen.findByText('I ran it, connect'))
    expect((await screen.findByTestId('zfs-node-verify-failure')).textContent).toBe(NODE_REMOVED)
  })

  it('toasts a failed check', async () => {
    failing.add('verifyZfsNode')
    nodes = [makeNode()]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Check pve1 again'))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(CHECK_FAILED, 'error'))
  })

  it('keeps the remove dialog open with the failure, clears it for another node, and asks anew after a try worked', async () => {
    failing.add('removeZfsNode')
    nodes = [makeNode(), makeNode({ id: 2, name: 'pve2' })]
    await renderCard()
    const user = setupUser()
    const remove = async () => await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
    await user.click(await screen.findByLabelText('Remove pve1'))
    await remove()
    expect((await within(screen.getByRole('alertdialog')).findByRole('alert')).textContent).toBe(removalFailureMessage(new Error('failed'), 'pve1'))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await user.click(screen.getByLabelText('Remove pve2'))
    expect(within(screen.getByRole('alertdialog')).queryByRole('alert')).toBeNull()

    await remove()
    await within(screen.getByRole('alertdialog')).findByRole('alert')
    failing.clear()
    await remove()
    await user.click(await screen.findByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await user.click(screen.getByLabelText('Remove pve1'))
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDefined()
    expect(showToast).not.toHaveBeenCalled()
  })

  it('says the setup script could not be loaded', async () => {
    failing.add('getZfsNodeSetupScript')
    nodes = [makeNode({ state: 'key_refused' })]
    await renderCard()
    const user = setupUser()
    await user.click(await screen.findByLabelText('Show setup script for pve1'))
    expect((await screen.findByRole('alert')).textContent).toBe("Couldn't load the setup script. Reload the page and try again.")
  })
})
