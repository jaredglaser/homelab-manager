import { describe, it, expect, mock, beforeEach, spyOn } from 'bun:test'
import { createElement, type ReactNode } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@/lib/test/testing-library'
import { setupUser } from '@/lib/test/user-event'
import { seedSession } from '@/lib/test/session'
import { mockModule } from '@/lib/test/mock-module'
import { FakeMuxConnection } from '@/lib/test/fake-mux'
import type * as ProxmoxFunctions from '@/data/proxmox/functions'
import type * as ToastAtom from '@/hooks/toastAtom'
import type * as MuxConnection from '@/lib/mux/mux-connection'
import { removalFailureMessage } from '@/lib/errors/server-fn-error-copy'
import { PROXMOX_LOAD_FAILED, proxmoxAddressTaken } from '@/lib/errors/proxmox-connection-copy'
import type { SaveProxmoxConnectionResult } from '@/data/proxmox/connection-handlers'
import type { ProxmoxConnectionSummary } from '@/types/proxmox'

const showToast = mock<(message: string, severity: string) => void>(() => undefined)
mockModule<typeof ToastAtom>('@/hooks/toastAtom', (real) => ({ ...real, useToast: () => ({ showToast }) }))

const fakeMux = new FakeMuxConnection()
mockModule<typeof MuxConnection>('@/lib/mux/mux-connection', (real) => ({ ...real, muxConnection: fakeMux }))

const saved: ProxmoxConnectionSummary = { id: 1, name: 'homelab', address: 'pve.lan', port: 8006, tokenId: 'root@pam!hlm', allowSelfSignedCerts: true }
let saveAnswer: () => Promise<SaveProxmoxConnectionResult> = () => Promise.resolve({ ok: true, connection: saved })
let removeAnswer: () => Promise<{ removed: boolean }> = () => Promise.resolve({ removed: true })
const list = mock(() => Promise.resolve([saved]))

mockModule<typeof ProxmoxFunctions>('@/data/proxmox/functions', (real) => ({
  ...real,
  listProxmoxConnections: list,
  saveProxmoxConnection: (() => saveAnswer()),
  testProxmoxConnection: (() => Promise.resolve({ ok: true, clusterName: 'homelab', release: '9.0', nodeCount: 2 })),
  removeProxmoxConnection: (() => removeAnswer()),
}))

const { ProxmoxConnectionsCard } = await import('../ProxmoxConnectionsCard')

let queryClient: QueryClient

function renderCard() {
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children)
  render(<ProxmoxConnectionsCard />, { wrapper })
}

async function editAndSave(user: ReturnType<typeof setupUser>) {
  await user.click(await screen.findByRole('button', { name: 'Edit homelab' }))
  const dialog = await screen.findByRole('dialog')
  await user.click(within(dialog).getByRole('button', { name: 'Save' }))
  return dialog
}

describe('ProxmoxConnectionsCard', () => {
  beforeEach(() => {
    seedSession('admin')
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    fakeMux.subscriptions.clear()
    fakeMux.status = { connected: true, error: null }
    showToast.mockClear()
    list.mockClear()
    saveAnswer = () => Promise.resolve({ ok: true, connection: saved })
    removeAnswer = () => Promise.resolve({ removed: true })
  })

  it('shows the worker state from the live topic on the row', async () => {
    renderCard()
    await screen.findByText('homelab')
    act(() => fakeMux.emitWire('proxmox-state', 'data', {
      connections: [{ connectionId: '1', host: 'pve.lan', port: 8006, state: 'token_rejected', lastSuccessAt: null, updatedAt: 0 }],
    }))

    expect(await screen.findByText('Proxmox rejected the API token. Check the token ID and secret, and that the token can read the cluster.')).toBeDefined()
  })

  it('goes on trying a first load that fails, says so meanwhile, and shows the list once it loads', async () => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 20 } } })
    let down = true
    list.mockImplementation(() => (down ? Promise.reject(new Error('timeout')) : Promise.resolve([saved])))
    renderCard()
    await screen.findByText(PROXMOX_LOAD_FAILED)
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(5))

    down = false
    await screen.findByText('homelab')
    expect(screen.queryByText(PROXMOX_LOAD_FAILED)).toBeNull()
  })

  it('gives up reloading after a save, so the dialog does not stay open for the length of an outage', async () => {
    queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 1 } } })
    renderCard()
    const user = setupUser()
    await screen.findByText('homelab')
    list.mockImplementation(() => Promise.reject(new Error('timeout')))
    await editAndSave(user)

    await waitFor(() => expect(screen.queryByRole('dialog') === null).toBe(true))
    expect(screen.getByText('homelab')).toBeDefined()
    list.mockImplementation(() => Promise.resolve([saved]))
  })

  it('toasts the accepted message after a save and reloads the list', async () => {
    renderCard()
    const user = setupUser()
    await editAndSave(user)

    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Proxmox cluster saved. Stats start within a few seconds.', 'success'))
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('keeps the form open with the reason for an address another connection uses', async () => {
    saveAnswer = () => Promise.resolve({ ok: false, code: 'address_taken' })
    renderCard()
    const user = setupUser()
    const dialog = await editAndSave(user)

    const refusal = await within(dialog).findByText(proxmoxAddressTaken('pve.lan'))
    expect(within(dialog).getByLabelText('Address').getAttribute('aria-describedby')).toBe(refusal.id)
    expect(showToast).not.toHaveBeenCalled()
  })

  it('words a save that fails outright, and logs the cause', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    saveAnswer = () => Promise.reject(new Error('connect ECONNREFUSED 10.0.0.2:5432'))
    try {
      renderCard()
      const user = setupUser()
      const dialog = await editAndSave(user)

      expect(await within(dialog).findByText("Couldn't save the Proxmox connection. Try again.")).toBeDefined()
      expect(within(dialog).queryByText(/ECONNREFUSED/)).toBeNull()
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('keeps the remove dialog open with the failure, clears it on Cancel, and closes once a try works', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    removeAnswer = () => Promise.reject(new Error('boom'))
    try {
      renderCard()
      const user = setupUser()
      await user.click(await screen.findByRole('button', { name: 'Remove homelab' }))
      const remove = async () => await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))
      await remove()
      expect((await within(screen.getByRole('alertdialog')).findByRole('alert')).textContent).toBe(removalFailureMessage(new Error('boom'), 'homelab'))

      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      await user.click(screen.getByRole('button', { name: 'Remove homelab' }))
      expect(within(screen.getByRole('alertdialog')).queryByRole('alert')).toBeNull()

      await remove()
      await within(screen.getByRole('alertdialog')).findByRole('alert')
      removeAnswer = () => Promise.resolve({ removed: false })
      await remove()
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
      expect(showToast).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  const press = async (user: ReturnType<typeof setupUser>, action: 'Save' | 'Remove') => {
    if (action === 'Save') return await editAndSave(user)
    await user.click(await screen.findByRole('button', { name: 'Remove homelab' }))
    const dialog = screen.getByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }))
    return dialog
  }

  it.each(['Save', 'Remove'] as const)('shows a failed %s while the list is still reloading', async (action) => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined)
    saveAnswer = () => Promise.reject(new Error('boom'))
    removeAnswer = () => Promise.reject(new Error('boom'))
    const reload = Promise.withResolvers<ProxmoxConnectionSummary[]>()
    list.mockResolvedValueOnce([saved]).mockReturnValueOnce(reload.promise)
    try {
      renderCard()
      const dialog = await press(setupUser(), action)

      expect(await within(dialog).findByRole('alert')).toBeDefined()
      expect(list).toHaveBeenCalledTimes(2)
      expect(queryClient.isFetching()).toBe(1)
    } finally {
      await act(async () => { reload.resolve([saved]); await reload.promise })
      errorSpy.mockRestore()
    }
  })

  it.each(['Save', 'Remove'] as const)('keeps the dialog open after a %s that worked until the list is reloaded', async (action) => {
    const reload = Promise.withResolvers<ProxmoxConnectionSummary[]>()
    list.mockResolvedValueOnce([saved]).mockReturnValueOnce(reload.promise)
    renderCard()
    const dialog = await press(setupUser(), action)

    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    expect(dialog.isConnected).toBe(true)
    expect(within(dialog).getByRole('button', { name: action }).querySelector('[data-slot="spinner"]')).not.toBeNull()

    await act(async () => { reload.resolve([]); await reload.promise })
    await waitFor(() => expect(dialog.isConnected).toBe(false))
    expect(screen.queryByText('homelab')).toBeNull()
  })
})
