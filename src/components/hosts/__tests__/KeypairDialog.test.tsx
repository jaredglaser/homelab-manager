import { describe, it, expect, mock, spyOn } from 'bun:test'
import { render, screen, fireEvent } from '@testing-library/react'
import { setupUser } from '@/lib/test/user-event'
import '@/lib/test/testing-library'
import { KeypairDialog } from '@/components/hosts/KeypairDialog'
import { WRAP_LINES_LABEL } from '@/components/shared/CodeBlock'
import type { HostListItem } from '@/lib/hosts/host-utils'

function makeHost(overrides?: Partial<HostListItem>): HostListItem {
  return {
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
  }
}

const OLD_JWK = JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'old-x' })
const NEW_JWK = JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'new-x' })

function makeProps(overrides?: Partial<Parameters<typeof KeypairDialog>[0]>) {
  return {
    open: true,
    host: makeHost(),
    publicJwkJson: OLD_JWK,
    fingerprint: null,
    isLoading: false,
    isRotating: false,
    onView: mock(() => {}),
    onRotate: mock(() => {}),
    onClose: mock(() => {}),
    ...overrides,
  }
}

describe('KeypairDialog', () => {
  it('shows the pinned fingerprint so it can be compared with the agent log', () => {
    render(<KeypairDialog {...makeProps({ fingerprint: 'AB:CD:EF' })} />)
    expect(screen.getByTestId('host-fingerprint-display').textContent).toBe('AB:CD:EF')
  })

  it('shows the public key and fingerprint in code boxes with Copy and no wrap switch', () => {
    render(<KeypairDialog {...makeProps({ fingerprint: 'AB:CD:EF' })} />)
    expect(screen.getByTestId('host-pubkey-display').textContent).toBe(OLD_JWK)
    expect(screen.getByRole('button', { name: 'Copy public key' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Copy certificate fingerprint' })).toBeDefined()
    expect(screen.queryByRole('button', { name: WRAP_LINES_LABEL })).toBeNull()
  })

  it('omits the fingerprint when the host has no pinned certificate', () => {
    render(<KeypairDialog {...makeProps({ fingerprint: null })} />)
    expect(screen.queryByTestId('host-fingerprint-display')).toBeNull()
  })

  it('requires two clicks to rotate', () => {
    const onRotate = mock(() => {})
    render(<KeypairDialog {...makeProps({ onRotate })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
    expect(onRotate).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Confirm rotation' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Confirm rotation' }))
    expect(onRotate).toHaveBeenCalledTimes(1)
  })

  it('scrolls the rotation warning into view each time it appears', () => {
    // Chrome returns a promise from it, which React would call as the effect's cleanup.
    const scrollIntoView = spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => Promise.resolve() as unknown as undefined)
    try {
      render(<KeypairDialog {...makeProps()} />)
      expect(scrollIntoView).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
      expect(scrollIntoView.mock.calls).toEqual([[{ block: 'nearest' }]])
      expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByRole('alert'))

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
      expect(scrollIntoView).toHaveBeenCalledTimes(2)
    } finally {
      scrollIntoView.mockRestore()
    }
  })

  it('goes back to the key from Cancel at the rotation warning, without rotating or closing', () => {
    const props = makeProps()
    render(<KeypairDialog {...props} />)
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
    expect(screen.getByText(/Rotating replaces the stored keypair/)).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(screen.queryByText(/Rotating replaces the stored keypair/)).toBeNull()
    expect(screen.getByTestId('host-pubkey-display').textContent).toBe(OLD_JWK)
    expect(screen.getByRole('button', { name: 'Rotate keypair' })).toBeDefined()
    expect(props.onRotate).not.toHaveBeenCalled()
    expect(props.onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('exits the confirm state and shows a success alert when the rotated key arrives', () => {
    const { rerender } = render(<KeypairDialog {...makeProps()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rotation' }))

    rerender(<KeypairDialog {...makeProps({ publicJwkJson: NEW_JWK })} />)

    expect(screen.getByText(/Keypair rotated/)).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Confirm rotation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Rotate keypair' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDefined()
  })

  it('offers no way to rotate again until the dialog is reopened', () => {
    const onRotate = mock(() => {})
    const { rerender } = render(<KeypairDialog {...makeProps({ onRotate })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rotation' }))
    rerender(<KeypairDialog {...makeProps({ onRotate, publicJwkJson: NEW_JWK })} />)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onRotate).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: /rotate/i })).toBeNull()
  })

  it('resets the rotated state when the dialog reopens', () => {
    const { rerender } = render(<KeypairDialog {...makeProps()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Rotate keypair' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rotation' }))
    rerender(<KeypairDialog {...makeProps({ publicJwkJson: NEW_JWK })} />)
    expect(screen.queryByRole('button', { name: 'Rotate keypair' })).toBeNull()

    rerender(<KeypairDialog {...makeProps({ open: false, publicJwkJson: NEW_JWK })} />)
    rerender(<KeypairDialog {...makeProps({ publicJwkJson: NEW_JWK })} />)

    expect(screen.queryByText(/Keypair rotated/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Rotate keypair' })).toBeDefined()
  })

  it('stays open on Escape while a rotation is in flight', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<KeypairDialog {...makeProps({ isRotating: true, onClose })} />)

    await user.keyboard('{Escape}')

    expect(onClose).toHaveBeenCalledTimes(0)
    expect(screen.queryAllByRole('dialog')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Rotate keypair' }).hasAttribute('disabled')).toBe(true)
  })
})
