import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import '@/lib/test/testing-library'
import { setupUser } from '@/lib/test/user-event'
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session'
import { PROXMOX_CLUSTERS_HEADING, ProxmoxConnectionsCardView, type ProxmoxConnectionsCardViewProps } from '../ProxmoxConnectionsCard'
import { PROXMOX_CLUSTERS_SECTION_ID } from '../ProxmoxNotices'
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
    states: { connections: [state()] },
    onTest: mock(() => Promise.resolve(reached)),
    onSave: mock(() => Promise.resolve(null)),
    onRemove: mock(() => Promise.resolve(null)),
    ...overrides,
  }
  render(<ProxmoxConnectionsCardView {...props} />)
  return props
}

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

  it.each([
    ['Port', '8007', 'pve.lan'],
    ['Address', 'pve2.lan', 'pve2.lan'],
    ['Token ID (user@realm!token)', 'Root@pam!hlm', 'homelab'],
  ])('asks for the secret again once the %s changes, and sends nothing until it is given', async (label, value, name) => {
    const props = renderCard()
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Edit homelab' }))
    const dialog = await screen.findByRole('dialog')
    await user.clear(within(dialog).getByLabelText(label))
    await user.type(within(dialog).getByLabelText(label), value)

    expect(within(dialog).getByText('Enter the token secret again, because the address, port or token ID changed.')).toBeDefined()
    expect(within(dialog).queryByText(W2)).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    expect(within(dialog).getByRole('button', { name: 'Test connection' }).hasAttribute('disabled')).toBe(true)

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

  it.each([
    ['fd00::10', 'Put an IPv6 address in square brackets, for example [fd00::10].'],
    ['pve.lan:8006', 'Enter a host name or IP address, without https:// or a port.'],
  ])('words the address %p inline', async (address, message) => {
    renderCard({ connections: [] })
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Add cluster' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Address'), address)

    expect(within(dialog).getByText(message)).toBeDefined()
  })

  it('refuses a token ID that is not user@realm!token, inline, before anything is sent', async () => {
    const props = renderCard({ connections: [] })
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Add cluster' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Address'), 'pve.lan')
    await user.type(within(dialog).getByLabelText('Token ID (user@realm!token)'), 'root@pam')
    await user.type(within(dialog).getByLabelText('Token secret'), 'secret')

    expect(within(dialog).getByText('Enter the token ID as user@realm!token, for example root@pam!homelab-manager.')).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    await user.keyboard('{Enter}')
    expect(props.onSave).not.toHaveBeenCalled()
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

  it('keeps the form open with the reason when the save is refused', async () => {
    renderCard({ connections: [], onSave: mock(async () => 'A Proxmox connection to pve.lan already exists.') })
    const user = setupUser()
    const dialog = await fillNewConnection(user)

    await user.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(await within(dialog).findByText('A Proxmox connection to pve.lan already exists.')).toBeDefined()
    expect(screen.getByRole('dialog')).toBeDefined()
  })

  it('refuses an address with a scheme and a secret with a space before anything is sent', async () => {
    const props = renderCard({ connections: [] })
    const user = setupUser()
    await user.click(screen.getByRole('button', { name: 'Add cluster' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText('Address'), 'https://pve.lan')
    await user.type(within(dialog).getByLabelText('Token ID (user@realm!token)'), 'root@pam!hlm')
    await user.type(within(dialog).getByLabelText('Token secret'), 'ünicode')

    expect(within(dialog).getByText('Enter a host name or IP address, without https:// or a port.')).toBeDefined()
    expect(within(dialog).getByText('Use only letters, digits and symbols, with no spaces.')).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    expect(within(dialog).getByRole('button', { name: 'Test connection' }).hasAttribute('disabled')).toBe(true)
    await user.keyboard('{Enter}')
    expect(props.onSave).not.toHaveBeenCalled()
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
