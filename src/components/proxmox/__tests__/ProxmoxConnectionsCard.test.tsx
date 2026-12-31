import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import '@/lib/test/testing-library'
import { setupUser } from '@/lib/test/user-event'
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session'
import { PROXMOX_CLUSTERS_HEADING, ProxmoxConnectionsCardView, type ProxmoxConnectionsCardViewProps } from '../ProxmoxConnectionsCard'
import { PROXMOX_CLUSTERS_SECTION_ID } from '../ProxmoxNotices'
import {
  PROXMOX_ADDRESS_REQUIRED,
  PROXMOX_CONNECTION_GONE,
  PROXMOX_INVALID_ADDRESS,
  PROXMOX_INVALID_PORT,
  PROXMOX_INVALID_TOKEN,
  PROXMOX_INVALID_TOKEN_ID,
  PROXMOX_IPV6_NEEDS_BRACKETS,
  PROXMOX_LIMIT_REACHED,
  PROXMOX_SAVE_FAILED,
  PROXMOX_SECRET_MISSING,
  PROXMOX_SECRET_REQUIRED,
  PROXMOX_TEST_FAILED,
  proxmoxAddressTaken,
} from '@/lib/errors/proxmox-connection-copy'
import type { TestProxmoxConnectionResult } from '@/data/proxmox/connection-handlers'
import type { ProxmoxCollectorStateView, ProxmoxConnectionSummary } from '@/types/proxmox'

const W1 = ['Address', 'Port', 'Token ID (user@realm!token)', 'Token secret', 'Allow self-signed certificate']
const W2 = 'Stored encrypted. Leave blank to keep the current secret.'
const W3 = 'Connected to homelab (Proxmox VE 9.0), 2 nodes.'
const W8 = 'Remove homelab? Its history stays, but no new stats are collected.'
const W9 = 'Only admins can change Proxmox connections.'

const saved: ProxmoxConnectionSummary = {
  id: 1,
  name: 'homelab',
  address: 'pve.lan',
  port: 8006,
  tokenId: 'root@pam!hlm',
  allowSelfSignedCerts: true,
}

function state(overrides: Partial<ProxmoxCollectorStateView> = {}): ProxmoxCollectorStateView {
  return { connectionId: '1', host: 'pve.lan', port: 8006, state: 'collecting', lastSuccessAt: null, updatedAt: 0, ...overrides }
}

const reached: TestProxmoxConnectionResult = { ok: true, clusterName: 'homelab', release: '9.0', nodeCount: 2 }

function renderCard(overrides: Partial<ProxmoxConnectionsCardViewProps> = {}) {
  const props: ProxmoxConnectionsCardViewProps = {
    connections: [saved],
    isLoading: false,
    loadFailed: false,
    states: { connections: [state()] },
    onTest: mock(() => Promise.resolve(reached)),
    onSave: mock(() => Promise.resolve(null)),
    onRemove: mock(() => Promise.resolve(null)),
    ...overrides,
  }
  render(<ProxmoxConnectionsCardView {...props} />)
  return props
}

async function openForm(user: ReturnType<typeof setupUser>, button: 'Add cluster' | 'Edit homelab') {
  await user.click(screen.getByRole('button', { name: button }))
  return within(await screen.findByRole('dialog'))
}

type Form = Awaited<ReturnType<typeof openForm>>

/** The message under a field, or null while the field has no error. */
function errorUnder(form: Form, label: string): string | null {
  const input = form.getByLabelText(label)
  if (input.getAttribute('aria-invalid') !== 'true') return null
  return document.getElementById(input.getAttribute('aria-describedby')!)!.textContent
}

const TOKEN_ID = 'Token ID (user@realm!token)'

async function fillNewConnection(user: ReturnType<typeof setupUser>, secret = 'wrong-secret') {
  await user.click(screen.getByRole('button', { name: 'Add cluster' }))
  const dialog = await screen.findByRole('dialog')
  await user.type(within(dialog).getByLabelText('Address'), 'pve.lan')
  await user.type(within(dialog).getByLabelText('Token ID (user@realm!token)'), 'root@pam!hlm')
  await user.type(within(dialog).getByLabelText('Token secret'), secret)
  return dialog
}

describe('ProxmoxConnectionsCardView', () => {
  beforeEach(() => seedSession('admin'))

  it('is a section named Proxmox clusters that the Proxmox page can link to, while loading too', () => {
    expect(PROXMOX_CLUSTERS_HEADING).toBe('Proxmox clusters')
    renderCard({ isLoading: true, connections: [] })
    const section = screen.getByRole('region', { name: PROXMOX_CLUSTERS_HEADING })
    expect(section.id).toBe(PROXMOX_CLUSTERS_SECTION_ID)
    expect(within(section).getByRole('heading', { level: 2 }).textContent).toBe(PROXMOX_CLUSTERS_HEADING)
  })

  it('labels the form fields with the accepted copy, without the keep-secret hint when adding', async () => {
    renderCard({ connections: [] })
    const user = setupUser()

    await user.click(screen.getByRole('button', { name: 'Add cluster' }))
    const add = await screen.findByRole('dialog')
    for (const label of W1) expect(within(add).getByText(label)).toBeDefined()
    expect(within(add).queryByText(W2)).toBeNull()
  })

  it('offers Add only while no cluster is saved', () => {
    renderCard()
    expect(screen.queryByRole('button', { name: 'Add cluster' })).toBeNull()
  })

  it('shows the keep-secret hint when editing', async () => {
    renderCard()
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const edit = await screen.findByRole('dialog')
    expect(within(edit).getByText(W2)).toBeDefined()
    expect((within(edit).getByLabelText('Address') as HTMLInputElement).value).toBe('pve.lan')
    expect((within(edit).getByLabelText('Token secret') as HTMLInputElement).value).toBe('')
  })

  it('saves a new connection without testing it first, with no name so the server names it after the address', async () => {
    const props = renderCard({ connections: [] })
    const user = setupUser()
    const dialog = await fillNewConnection(user)

    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1))
    expect(props.onTest).not.toHaveBeenCalled()
    expect(props.onSave).toHaveBeenCalledWith({
      address: 'pve.lan', port: 8006, tokenId: 'root@pam!hlm', tokenSecret: 'wrong-secret', allowSelfSignedCerts: true,
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows the cluster it reached, and saves under that cluster name', async () => {
    const props = renderCard({ connections: [] })
    const user = setupUser()
    const dialog = await fillNewConnection(user, 'right-secret')

    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }))
    expect(await within(dialog).findByText(W3)).toBeDefined()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1))
    expect((props.onSave as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({ name: 'homelab' })
  })

  it.each(['Test connection', 'Save'] as const)('keeps %s named while its call runs, with a spinner beside the label', async (name) => {
    let settle: () => void = () => undefined
    const pending = new Promise<void>((resolve) => { settle = resolve })
    renderCard({
      connections: [],
      onTest: mock(() => pending.then(() => reached)),
      onSave: mock(() => pending.then(() => null)),
    })
    const user = setupUser()
    const dialog = await fillNewConnection(user)

    await user.click(within(dialog).getByRole('button', { name }))
    const button = within(dialog).getByRole('button', { name })
    expect(button.hasAttribute('disabled')).toBe(true)
    expect(button.querySelector('[data-slot="spinner"]')).not.toBeNull()
    await act(async () => { settle(); await pending })
    expect(document.querySelector('[data-slot="spinner"]')).toBeNull()
  })

  it.each([
    ['unreachable', "Couldn't reach pve.lan on port 8006. Check the address and that the port is open from the server running Homelab Manager."],
    ['token_rejected', 'Proxmox rejected the token. Check the token ID and secret.'],
    ['certificate_refused', "Proxmox's certificate isn't trusted. Turn on \"Allow self-signed certificate\" or give Proxmox a trusted certificate."],
  ] as const)('words a %s test failure for the user', async (code, message) => {
    renderCard({ connections: [], onTest: mock(() => Promise.resolve({ ok: false as const, code })) })
    const user = setupUser()
    const dialog = await fillNewConnection(user)

    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }))

    expect(await within(dialog).findByText(message)).toBeDefined()
  })

  it.each(['Save', 'Test connection'])('%s on an empty form shows every missing field, focuses Address and sends nothing', async (name) => {
    const props = renderCard({ connections: [] })
    const user = setupUser()
    const form = await openForm(user, 'Add cluster')
    await user.clear(form.getByLabelText('Port'))

    await user.click(form.getByRole('button', { name }))

    await waitFor(() => expect(errorUnder(form, 'Address')).toBe(PROXMOX_ADDRESS_REQUIRED))
    expect(errorUnder(form, 'Port')).toBe(PROXMOX_INVALID_PORT)
    expect(errorUnder(form, TOKEN_ID)).toBe(PROXMOX_INVALID_TOKEN_ID)
    expect(errorUnder(form, 'Token secret')).toBe(PROXMOX_SECRET_MISSING)
    expect(document.activeElement).toBe(form.getByLabelText('Address'))
    expect(props.onSave).not.toHaveBeenCalled()
    expect(props.onTest).not.toHaveBeenCalled()
  })

  it.each([
    ['Address', 'fd00::10', PROXMOX_IPV6_NEEDS_BRACKETS, '[fd00::10]'],
    ['Address', 'https://pve.lan', PROXMOX_INVALID_ADDRESS, 'pve.lan'],
    ['Port', '65536', PROXMOX_INVALID_PORT, '8006'],
    [TOKEN_ID, 'root@pam', PROXMOX_INVALID_TOKEN_ID, 'root@pam!hlm'],
    ['Token secret', 'ünicode', PROXMOX_INVALID_TOKEN, 'secret'],
  ])('shows what is wrong with the %s %p once the field is left, and until it is right', async (label, wrong, message, right) => {
    renderCard({ connections: [] })
    const user = setupUser()
    const form = await openForm(user, 'Add cluster')
    const input = form.getByLabelText(label)
    await user.clear(input)
    await user.type(input, wrong.replaceAll('[', '[['))
    expect(errorUnder(form, label)).toBeNull()

    await user.tab()
    await waitFor(() => expect(errorUnder(form, label)).toBe(message))

    await user.clear(input)
    await user.type(input, right.replaceAll('[', '[['))
    await waitFor(() => expect(errorUnder(form, label)).toBeNull())
  })

  it.each([
    ['Address', 'pve2.lan', 'pve.lan'],
    ['Port', '8007', '8006'],
    [TOKEN_ID, 'root@pam!other', 'root@pam!hlm'],
  ])('takes the request for the secret back once the old %s is put back', async (label, changed, old) => {
    renderCard()
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.clear(form.getByLabelText(label))
    await user.type(form.getByLabelText(label), changed)
    await waitFor(() => expect(errorUnder(form, 'Token secret')).toBe(PROXMOX_SECRET_REQUIRED))
    expect(form.queryByText(W2)).toBeNull()

    await user.clear(form.getByLabelText(label))
    await user.type(form.getByLabelText(label), old)
    await waitFor(() => expect(errorUnder(form, 'Token secret')).toBeNull())
    expect(form.getByText(W2)).toBeDefined()
  })

  it('takes the request for the secret back as soon as a new one is typed, before the field is left', async () => {
    renderCard()
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.type(form.getByLabelText('Port'), '{Backspace}7')
    await waitFor(() => expect(errorUnder(form, 'Token secret')).toBe(PROXMOX_SECRET_REQUIRED))

    await user.type(form.getByLabelText('Token secret'), 'n')

    await waitFor(() => expect(errorUnder(form, 'Token secret')).toBeNull())
    expect(document.activeElement).toBe(form.getByLabelText('Token secret'))
  })

  it.each(['Address', 'Port', TOKEN_ID, 'Token secret', 'Allow self-signed certificate'])('drops the test result once %s changes', async (label) => {
    renderCard()
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.click(form.getByRole('button', { name: 'Test connection' }))
    await form.findByText(W3)

    if (label === 'Allow self-signed certificate') await user.click(form.getByRole('switch', { name: label }))
    else await user.type(form.getByLabelText(label), '1')

    await waitFor(() => expect(form.queryByText(W3)).toBeNull())
  })

  it.each(['Test connection', 'Save'])('locks every field and button and stays open while %s runs', async (name) => {
    const { promise, resolve } = Promise.withResolvers<null>()
    renderCard({ onTest: mock(() => promise.then(() => reached)), onSave: mock(() => promise) })
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.click(form.getByRole('button', { name }))

    await waitFor(() => expect(document.querySelector('[data-slot="spinner"]')).not.toBeNull())
    for (const label of ['Address', 'Port', TOKEN_ID, 'Token secret']) {
      expect(form.getByLabelText(label).hasAttribute('disabled')).toBe(true)
    }
    expect(form.getByRole('switch').getAttribute('aria-disabled')).toBe('true')
    for (const button of ['Cancel', 'Test connection', 'Save']) {
      expect(form.getByRole('button', { name: button }).hasAttribute('disabled')).toBe(true)
    }
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeDefined()
    await act(async () => { resolve(null); await promise })
  })

  it.each([
    ['Address', proxmoxAddressTaken('pve.lan'), 'address'],
    ['Token secret', PROXMOX_SECRET_REQUIRED, 'tokenSecret'],
  ] as const)('puts a refused %s under its field with the cursor there, not in the red box', async (label, message, field) => {
    renderCard({ onSave: mock(() => Promise.resolve({ message, field })) })
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.click(form.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(errorUnder(form, label)).toBe(message))
    expect(form.getAllByText(message)).toHaveLength(1)
    expect(document.querySelector('[data-slot="alert"]')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(form.getByLabelText(label)))
  })

  it('puts a test that needs the secret again under the secret, and drops the last result', async () => {
    const answers: TestProxmoxConnectionResult[] = [reached, { ok: false, code: 'secret_required' }]
    renderCard({ onTest: mock(() => Promise.resolve(answers.shift()!)) })
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.click(form.getByRole('button', { name: 'Test connection' }))
    await form.findByText(W3)
    await user.click(form.getByRole('button', { name: 'Test connection' }))

    await waitFor(() => expect(errorUnder(form, 'Token secret')).toBe(PROXMOX_SECRET_REQUIRED))
    expect(document.querySelector('[data-slot="alert"]')).toBeNull()
  })

  it.each([PROXMOX_LIMIT_REACHED, PROXMOX_CONNECTION_GONE, PROXMOX_SAVE_FAILED])('shows the failed save %p in the red box', async (message) => {
    renderCard({ onSave: mock(() => Promise.resolve({ message, field: null })) })
    const user = setupUser()
    const form = await openForm(user, 'Edit homelab')
    await user.click(form.getByRole('button', { name: 'Save' }))

    expect((await form.findByText(message)).closest('[data-slot="alert"]')).not.toBeNull()
  })

  it('shows a test that found the connection removed, and one that could not run, in the red box', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      renderCard({ 
        onTest: mock<ProxmoxConnectionsCardViewProps['onTest']>()
          .mockResolvedValueOnce({ ok: false, code: 'not_found' })
          .mockRejectedValueOnce(new Error('boom')),
      })
      const user = setupUser()
      const form = await openForm(user, 'Edit homelab')
      for (const message of [PROXMOX_CONNECTION_GONE, PROXMOX_TEST_FAILED]) {
        await user.click(form.getByRole('button', { name: 'Test connection' }))
        expect((await form.findByText(message)).closest('[data-slot="alert"]')).not.toBeNull()
      }
    } finally {
      errorSpy.mockRestore()
    }
  })

  it.each([
    ['Port', '8007', 'homelab'],
    ['Address', 'pve2.lan', 'pve2.lan'],
    ['Token ID (user@realm!token)', 'Root@pam!hlm', 'homelab'],
  ])('asks for the secret again once the %s changes, and sends nothing until it is given', async (label, value, name) => {
    const props = renderCard()
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const dialog = await screen.findByRole('dialog')
    await user.clear(within(dialog).getByLabelText(label))
    await user.type(within(dialog).getByLabelText(label), value)

    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }))
    expect(await within(dialog).findByText(PROXMOX_SECRET_REQUIRED)).toBeDefined()
    expect(within(dialog).queryByText(W2)).toBeNull()
    expect(props.onSave).not.toHaveBeenCalled()
    expect(props.onTest).not.toHaveBeenCalled()

    await user.type(within(dialog).getByLabelText('Token secret'), 'new-secret')
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1))
    const sentForm = (props.onSave as ReturnType<typeof mock>).mock.calls[0][0] as Record<string, unknown>
    expect(sentForm).toMatchObject({ id: 1, tokenSecret: 'new-secret' })
    expect(sentForm.name).toBe(name)
    expect(props.onTest).not.toHaveBeenCalled()
  })

  it('edits a connection with the secret left blank while the address, port and token ID stay, so the stored one is kept', async () => {
    const props = renderCard()
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('switch', { name: 'Allow self-signed certificate' }))

    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }))
    expect(await within(dialog).findByText(W3)).toBeDefined()
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1))
    expect((props.onTest as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({ id: 1, tokenSecret: '' })
    expect((props.onSave as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({
      id: 1, address: 'pve.lan', port: 8006, tokenId: 'root@pam!hlm', tokenSecret: '', allowSelfSignedCerts: false,
    })
  })

  it('keeps the name of an edited connection whose address is unchanged', async () => {
    const props = renderCard()
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('switch', { name: 'Allow self-signed certificate' }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledTimes(1))
    expect((props.onSave as ReturnType<typeof mock>).mock.calls[0][0]).toMatchObject({ name: 'homelab', allowSelfSignedCerts: false })
  })

  it('shows the worker state next to a passing test, so a worker that cannot reach Proxmox stays visible', async () => {
    renderCard({ states: { connections: [state({ state: 'unreachable' })] } })
    const user = setupUser()
    expect(screen.getByText("Can't reach Proxmox at pve.lan:8006.")).toBeDefined()

    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }))
    expect(await within(dialog).findByText(W3)).toBeDefined()

    expect(screen.getByText("Can't reach Proxmox at pve.lan:8006.")).toBeDefined()
  })

  it.each([
    ['collecting', 'Collecting'],
    ['token_rejected', 'Proxmox rejected the API token. Check the token ID and secret, and that the token can read the cluster.'],
    ['certificate_refused', "Proxmox's certificate isn't trusted. Allow self-signed certificates for this connection, or give Proxmox a trusted certificate."],
    ['key_unreadable', "Homelab Manager can't read the saved token secret for pve.lan:8006, so collection stopped. Check that the worker has the master key the secret was saved with."],
  ] as const)('shows the worker state %s on the row', (kind, text) => {
    renderCard({ states: { connections: [state({ state: kind })] } })
    expect(screen.getByText(text)).toBeDefined()
  })

  it('asks before removing, in the accepted words, and removes on confirm', async () => {
    const props = renderCard()
    const user = setupUser()

    await user.click(screen.getByRole('button', { name: 'Remove homelab' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Proxmox cluster' })
    expect(within(dialog).getByText(W8)).toBeDefined()
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))

    await waitFor(() => expect(props.onRemove).toHaveBeenCalledWith(saved))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('says that the list could not be loaded, and offers no Add, while the first load fails', () => {
    renderCard({ connections: [], isLoading: true, loadFailed: true })
    expect(screen.getByRole('alert').textContent).toBe('Could not load the Proxmox clusters. Trying again.')
    expect(screen.queryByText('No Proxmox cluster added yet.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add cluster' })).toBeNull()
  })

  it('says so when no cluster is added', () => {
    renderCard({ connections: [], states: { connections: [] } })
    expect(screen.getByText('No Proxmox cluster added yet.')).toBeDefined()
  })

  it.each(['viewer', 'operator'] as const)('shows a %s the connection but every change disabled, with the admin-only reason', async (role) => {
    seedSession(role)
    const props = renderCard()
    const user = setupUser()

    expect(screen.getByText('homelab')).toBeDefined()
    for (const name of ['Edit homelab', 'Remove homelab']) {
      const button = screen.getByRole('button', { name })
      expect(button.getAttribute('aria-disabled')).toBe('true')
      expect(roleReasonOf(button)).toBe(W9)
      await user.click(button)
    }
    await user.hover(screen.getByRole('button', { name: 'Edit homelab' }))
    expect(await findOpenTooltip()).toBe(W9)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(props.onRemove).not.toHaveBeenCalled()
  })

  it.each(['viewer', 'operator'] as const)('shows a %s Add disabled with the admin-only reason while no cluster is saved', async (role) => {
    seedSession(role)
    renderCard({ connections: [], states: { connections: [] } })
    const user = setupUser()

    const add = screen.getByRole('button', { name: 'Add cluster' })
    expect(add.getAttribute('aria-disabled')).toBe('true')
    expect(roleReasonOf(add)).toBe(W9)
    await user.click(add)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
