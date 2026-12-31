import { useLayoutEffect } from 'react'
import { describe, it, expect, mock } from 'bun:test'
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react'
import { withSlowFade } from '@/lib/test/slow-fade'
import { setupUser, activateWithKey } from '@/lib/test/user-event'
import '@/lib/test/testing-library'
import {
  RemoveDialog,
  UNKNOWN_STACKS_MESSAGE,
  runningStacksMessage,
  EditDialog,
  PlaintextEnrollDialog,
  PLAINTEXT_ENROLL_CONFIRM_LABEL,
  PLAINTEXT_ENROLL_TITLE,
  plaintextEnrollMessage,
} from '@/components/hosts/HostDialogs'
import type { HostListItem } from '@/lib/hosts/host-utils'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'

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

describe('RemoveDialog', () => {
  const defaultProps = {
    open: true,
    hostName: 'server1',
    isOnline: true,
    runningStacks: [],
    error: null,
    isRemoving: false,
    onConfirm: mock(() => undefined),
    onClose: mock(() => undefined),
  }

  it('renders the host name in the dialog content', () => {
    render(<RemoveDialog {...defaultProps} />)
    expect(screen.getByText('server1')).toBeDefined()
  })

  it('says that the agent keeps running, and what to delete before the host is added again', () => {
    render(<RemoveDialog {...defaultProps} />)
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'The agent keeps running too. Stop it on the host. If you want to add this host again later, also delete the folder hlm-agent-tls in its stacks folder.',
    )
  })

  it('pins the words about stacks that keep running', () => {
    expect(runningStacksMessage(['caddy', 'immich'], true)).toBe(
      '2 stacks keep running on this host: caddy and immich. The app cannot stop them after the removal. To stop them, cancel and tear them down first.',
    )
    expect(runningStacksMessage(['caddy'], true)).toBe(
      '1 stack keeps running on this host: caddy. The app cannot stop it after the removal. To stop it, cancel and tear it down first.',
    )
    expect(runningStacksMessage(['caddy', 'immich'], false)).toBe(
      '2 stacks were last seen running on this host: caddy and immich. The app cannot stop them after the removal. To stop them, cancel, bring the host back online and tear them down first.',
    )
    expect(runningStacksMessage(['caddy'], false)).toBe(
      '1 stack was last seen running on this host: caddy. The app cannot stop it after the removal. To stop it, cancel, bring the host back online and tear it down first.',
    )
    expect(UNKNOWN_STACKS_MESSAGE).toBe('Stacks that run on this host keep running. The app cannot stop them after the removal.')
  })

  it.each([
    ['names the stacks that keep running', ['caddy', 'immich'], true, runningStacksMessage(['caddy', 'immich'], true)],
    ['names the stacks last seen running on a host that is not online', ['caddy'], false, runningStacksMessage(['caddy'], false)],
    ['warns in general while it does not know which stacks run', null, true, UNKNOWN_STACKS_MESSAGE],
  ])('%s', (_label, runningStacks, isOnline, message) => {
    render(<RemoveDialog {...defaultProps} runningStacks={runningStacks} isOnline={isOnline} />)
    expect(screen.getByText(message)).toBeDefined()
  })

  it('asks in an alert dialog titled Remove host', () => {
    render(<RemoveDialog {...defaultProps} />)
    expect(screen.getByRole('alertdialog', { name: 'Remove host' })).toBeDefined()
  })

  it('calls onConfirm when Remove button is clicked', async () => {
    const user = setupUser()
    const onConfirm = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} onConfirm={onConfirm} />)
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('calls onConfirm when Remove is activated from the keyboard', async () => {
    const user = setupUser()
    const onConfirm = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} onConfirm={onConfirm} />)
    await activateWithKey(user, screen.getByRole('button', { name: 'Remove' }), '{Enter}')
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when Cancel button is clicked', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when Cancel is activated from the keyboard', async () => {
    const user = setupUser()
    const onClose = mock()
    render(<RemoveDialog {...defaultProps} onClose={onClose} />)
    await activateWithKey(user, screen.getByRole('button', { name: 'Cancel' }), ' ')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('disables Remove and Cancel buttons while isRemoving', () => {
    render(<RemoveDialog {...defaultProps} isRemoving={true} />)
    expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: 'Remove' }).getAttribute('aria-disabled')).toBe('true')
  })

  it('calls onClose when Escape is pressed', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('stays open on Escape while isRemoving', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} isRemoving={true} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(0)
    expect(screen.queryAllByRole('alertdialog')).toHaveLength(1)
  })

  it('does not call onConfirm while isRemoving', async () => {
    const user = setupUser()
    const onConfirm = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} isRemoving={true} onConfirm={onConfirm} />)
    await user.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('stays open on a backdrop click', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<RemoveDialog {...defaultProps} onClose={onClose} />)
    await user.click(document.querySelectorAll('[data-slot="alert-dialog-backdrop"]')[0])
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryAllByRole('alertdialog')).toHaveLength(1)
  })

  it('does not render when open is false', () => {
    render(<RemoveDialog {...defaultProps} open={false} />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('shows the warning about deploy history deletion', () => {
    render(<RemoveDialog {...defaultProps} />)
    expect(screen.getByText(/delete all deploy history/)).toBeDefined()
  })
})

describe('EditDialog', () => {
  const defaultProps = {
    open: true,
    host: makeHost(),
    isUpdating: false,
    onConfirm: mock(() => Promise.resolve<ServerFailureCopy | null>(null)),
    onClose: mock(() => undefined),
  }

  it('renders Edit host title', () => {
    render(<EditDialog {...defaultProps} />)
    expect(screen.getByRole('dialog', { name: 'Edit host' })).toBeDefined()
  })

  it('pre-fills Host name field from host prop', () => {
    render(<EditDialog {...defaultProps} />)
    const nameInput = screen.getByLabelText('Edit host name') as HTMLInputElement
    expect(nameInput.value).toBe('server1')
  })

  it('pre-fills Agent URL field from host prop', () => {
    render(<EditDialog {...defaultProps} />)
    const urlInput = screen.getByLabelText('Edit agent URL') as HTMLInputElement
    expect(urlInput.value).toBe('http://192.168.1.10:9090')
  })

  it('Save button is enabled when both fields have values', () => {
    render(<EditDialog {...defaultProps} />)
    const saveBtn = screen.getByRole('button', { name: 'Save' })
    expect(saveBtn.hasAttribute('disabled')).toBe(false)
  })

  it('renders the Host name field as read-only', () => {
    render(<EditDialog {...defaultProps} />)
    const nameInput = screen.getByLabelText('Edit host name') as HTMLInputElement
    expect(nameInput.disabled).toBe(true)
  })

  it('shows helper text explaining the name is fixed', () => {
    render(<EditDialog {...defaultProps} />)
    expect(screen.getByText(/fixed after enrollment/i)).toBeDefined()
  })

  it('keeps Save enabled even though the name field cannot be edited', () => {
    render(<EditDialog {...defaultProps} />)
    const saveBtn = screen.getByRole('button', { name: 'Save' })
    expect(saveBtn.hasAttribute('disabled')).toBe(false)
  })

  it.each(['', '   '])('keeps Save on for the Agent URL %p, and pressing it shows the message, focuses the field and sends nothing', async (value) => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    const input = screen.getByLabelText('Edit agent URL')
    await user.clear(input)
    if (value) await user.type(input, value)
    const saveBtn = screen.getByRole('button', { name: 'Save' })
    expect(saveBtn.hasAttribute('disabled')).toBe(false)
    await user.click(saveBtn)
    expect((await screen.findByRole('alert')).textContent).toBe('Enter the full agent URL, such as https://192.168.1.10:9090.')
    expect(document.activeElement).toBe(input)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it.each(['nas.local', 'not a url', '256.256.256.256:9090', 'ftp://example'])('explains that %p is not a full URL and does not save', async (value) => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    const input = screen.getByLabelText('Edit agent URL')
    await user.clear(input)
    await user.type(input, value)
    await user.tab()
    expect((await screen.findByRole('alert')).textContent).toBe('Enter the full agent URL, such as https://192.168.1.10:9090.')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('clears the message from Save as a valid URL is typed, without leaving the field', async () => {
    const user = setupUser()
    render(<EditDialog {...defaultProps} />)
    const input = screen.getByLabelText('Edit agent URL')
    await user.clear(input)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    await user.type(input, 'https://10.0.0.1:9090')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(document.activeElement).toBe(input)
  })

  it('runs the same check for Enter in the Agent URL field', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    const input = screen.getByLabelText('Edit agent URL')
    await user.clear(input)
    await user.type(input, 'nas.local{Enter}')
    expect((await screen.findByRole('alert')).textContent).toBe('Enter the full agent URL, such as https://192.168.1.10:9090.')
    expect(onConfirm).not.toHaveBeenCalled()
    await user.clear(input)
    await user.type(input, 'https://[[fe80::1]:9090{Enter}')
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(1, 'server1', 'https://[fe80::1]:9090'))
  })

  it('puts an Agent URL the server refused under the field and clears it as the URL is edited', async () => {
    const user = setupUser()
    const refusal = { message: 'The value for "Agent URL" was not accepted. Check it and try again.', field: 'agentUrl' }
    render(<EditDialog {...defaultProps} onConfirm={mock(() => Promise.resolve<ServerFailureCopy | null>(refusal))} />)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(refusal.message)
    expect(alert.closest('[data-slot="field"]')).not.toBeNull()
    expect(screen.getByLabelText('Edit agent URL').getAttribute('aria-invalid')).toBe('true')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Edit agent URL')))
    await user.type(screen.getByLabelText('Edit agent URL'), '/')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('shows the same refusal again after a save in between succeeded', async () => {
    const user = setupUser()
    const refusal = { message: 'The value for "Agent URL" was not accepted. Check it and try again.', field: 'agentUrl' }
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(refusal))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    onConfirm.mockImplementation(() => Promise.resolve(null))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    onConfirm.mockImplementation(() => Promise.resolve(refusal))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toBe(refusal.message)
    expect(onConfirm).toHaveBeenCalledTimes(3)
  })

  it('sends one save when Save is pressed twice before the first settles', async () => {
    const user = setupUser()
    let settle: (refusal: ServerFailureCopy | null) => void = () => undefined
    const pending = new Promise<ServerFailureCopy | null>((resolve) => { settle = resolve })
    const onConfirm = mock(() => pending)
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await user.click(screen.getAllByRole('button').at(-1)!)
    await user.type(screen.getByLabelText('Edit agent URL'), '{Enter}')
    await act(async () => { settle(null); await pending })
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('drops a message when the dialog is closed and opened again', async () => {
    const user = setupUser()
    const view = render(<EditDialog {...defaultProps} />)
    await user.clear(screen.getByLabelText('Edit agent URL'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    view.rerender(<EditDialog {...defaultProps} open={false} host={null} />)
    view.rerender(<EditDialog {...defaultProps} />)
    expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://192.168.1.10:9090')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('clears the Agent URL message once the URL is valid', async () => {
    const user = setupUser()
    render(<EditDialog {...defaultProps} />)
    const input = screen.getByLabelText('Edit agent URL')
    await user.clear(input)
    await user.tab()
    await screen.findByRole('alert')
    await user.type(input, 'https://10.0.0.1:9090')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('calls onConfirm with hostId, the unchanged host name, and trimmed agentUrl', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    await user.clear(screen.getByLabelText('Edit agent URL'))
    await user.type(screen.getByLabelText('Edit agent URL'), '  http://10.0.0.1:9090  ')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith(1, 'server1', 'http://10.0.0.1:9090')
  })

  it('calls onConfirm when Save is activated from the keyboard', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    await activateWithKey(user, screen.getByRole('button', { name: 'Save' }), ' ')
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith(1, 'server1', 'http://192.168.1.10:9090')
  })

  it('saves against the id of the host it was given', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} host={makeHost({ id: 7, name: 'server7' })} onConfirm={onConfirm} />)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onConfirm).toHaveBeenCalledWith(7, 'server7', 'http://192.168.1.10:9090')
  })

  it('calls onClose when Cancel is clicked', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<EditDialog {...defaultProps} onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when Cancel is activated from the keyboard', async () => {
    const user = setupUser()
    const onClose = mock()
    render(<EditDialog {...defaultProps} onClose={onClose} />)
    await activateWithKey(user, screen.getByRole('button', { name: 'Cancel' }), '{Enter}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('disables inputs and buttons while isUpdating', () => {
    render(<EditDialog {...defaultProps} isUpdating={true} />)
    const nameInput = screen.getByLabelText('Edit host name') as HTMLInputElement
    const urlInput = screen.getByLabelText('Edit agent URL') as HTMLInputElement
    const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
    expect(nameInput.disabled).toBe(true)
    expect(urlInput.disabled).toBe(true)
    expect(cancelBtn.hasAttribute('disabled')).toBe(true)
  })

  it('keeps Save off and sends nothing when there is no host, even with a URL typed in', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} host={null} onConfirm={onConfirm} />)
    await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.1:9090{Enter}')
    const saveBtn = screen.getByRole('button', { name: 'Save' })
    expect(saveBtn.hasAttribute('disabled')).toBe(true)
    await user.click(saveBtn)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('does not call onConfirm when Save is clicked with a cleared URL', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} onConfirm={onConfirm} />)
    await user.clear(screen.getByLabelText('Edit agent URL'))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('disables the Save button and does not call onConfirm while isUpdating', async () => {
    const user = setupUser()
    const onConfirm = mock(() => Promise.resolve<ServerFailureCopy | null>(null))
    render(<EditDialog {...defaultProps} isUpdating={true} onConfirm={onConfirm} />)
    const saveBtn = screen.getByRole('button', { name: 'Save' })
    expect(saveBtn.querySelector('[data-slot="spinner"]')).not.toBeNull()
    expect(saveBtn.hasAttribute('disabled')).toBe(true)
    await user.click(saveBtn)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('calls onClose when Escape is pressed', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<EditDialog {...defaultProps} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('stays open on Escape while isUpdating', async () => {
    const user = setupUser()
    const onClose = mock(() => undefined)
    render(<EditDialog {...defaultProps} isUpdating={true} onClose={onClose} />)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(0)
    expect(screen.queryAllByRole('dialog')).toHaveLength(1)
  })

  it('does not render when open is false', () => {
    render(<EditDialog {...defaultProps} open={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('resets fields when host prop changes', () => {
    const { rerender } = render(<EditDialog {...defaultProps} />)
    const newHost = makeHost({ id: 2, name: 'server2', agentUrl: 'http://10.0.0.2:9090' })
    rerender(<EditDialog {...defaultProps} host={newHost} />)
    const nameInput = screen.getByLabelText('Edit host name') as HTMLInputElement
    const urlInput = screen.getByLabelText('Edit agent URL') as HTMLInputElement
    expect(nameInput.value).toBe('server2')
    expect(urlInput.value).toBe('http://10.0.0.2:9090')
  })
})

describe('PlaintextEnrollDialog', () => {
  const server1 = { id: 1, name: 'server1' }
  const server2 = { id: 2, name: 'server2' }

  function renderDialog(host: typeof server1 | null = server1) {
    const props = { host, onConfirm: mock(() => undefined), onClose: mock(() => undefined) }
    const view = render(<PlaintextEnrollDialog {...props} />)
    return { ...props, ask: (next: typeof server1 | null) => view.rerender(<PlaintextEnrollDialog {...props} host={next} />) }
  }

  it('asks the question in words that say what trusting plain HTTP means', () => {
    expect(PLAINTEXT_ENROLL_TITLE).toBe('Enroll over plain HTTP?')
    expect(PLAINTEXT_ENROLL_CONFIRM_LABEL).toBe('Enroll over plain HTTP')
    expect(plaintextEnrollMessage('server1')).toBe(
      "The agent on server1 has no certificate and answers over plain HTTP. The dashboard cannot check that the certificate it gets back comes from this agent, and would trust it from then on. Continue only if you removed the agent's certificate files yourself.",
    )
  })

  it('shows the title, the message for its host, and a Cancel and a confirm button', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.textContent).toContain(PLAINTEXT_ENROLL_TITLE)
    expect(dialog.textContent).toContain(plaintextEnrollMessage('server1'))
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Cancel', PLAINTEXT_ENROLL_CONFIRM_LABEL])
  })

  it('confirms only from the confirm button', async () => {
    const user = setupUser()
    const props = renderDialog()
    await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
    expect(props.onConfirm).toHaveBeenCalledTimes(1)
    expect(props.onConfirm).toHaveBeenCalledWith(server1)
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('closes on its host before it asks about the next one, and its buttons answer for neither while it fades out', async () => {
    await withSlowFade(async (fadedOut) => {
      const { ask, onConfirm, onClose } = renderDialog()
      const popup = screen.getByRole('alertdialog')
      const [cancel, confirm] = screen.getAllByRole('button')

      ask(server2)
      expect(document.contains(confirm)).toBe(true)
      expect(popup.textContent).toContain(plaintextEnrollMessage('server1'))
      fireEvent.click(confirm)
      fireEvent.click(cancel)
      expect(onConfirm).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()

      fadedOut()
      await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toContain(plaintextEnrollMessage('server2')))
      expect(document.contains(popup)).toBe(false)
    })
  })

  it('does not answer for the next host when Escape lands as the question changes hosts', () => {
    const onClose = mock(() => undefined)
    function Page({ host }: Readonly<{ host: typeof server1 }>) {
      useLayoutEffect(() => {
        if (host === server2) document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      }, [host])
      return <PlaintextEnrollDialog host={host} onConfirm={() => undefined} onClose={onClose} />
    }
    const { rerender } = render(<Page host={server1} />)
    rerender(<Page host={server2} />)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes without confirming on Cancel and on Escape', async () => {
    const user = setupUser()
    const props = renderDialog()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
    await user.keyboard('{Escape}')
    expect(props.onClose).toHaveBeenCalledTimes(2)
    expect(props.onConfirm).not.toHaveBeenCalled()
  })

  it('renders nothing while closed', () => {
    renderDialog(null)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
})
