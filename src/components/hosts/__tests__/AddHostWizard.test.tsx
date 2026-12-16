import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { seedSession } from '@/lib/test/session'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'
import { setupUser, activateWithKey, type TestUser } from '@/lib/test/user-event'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import '@/lib/test/testing-library'
import AddHostWizard, { type PendingHostState } from '@/components/hosts/AddHostWizard'
import { VERIFY_KEEPS_RUNNING_MESSAGE } from '@/components/hosts/wizard-steps/VerifyConnectionStep'
import { WRAP_LINES_LABEL } from '@/components/shared/CodeBlock'

interface WizardProps {
  isCreating: boolean
  isProvisioning: boolean
  provisionError: TlsFailureGuidance | null
  pendingHost: PendingHostState | null
  onCreateHost: (name: string, capabilities: { docker: boolean }) => Promise<ServerFailureCopy | null>
  onVerify: (hostId: number, agentUrl: string) => Promise<ServerFailureCopy | null>
  onDiscard: () => void
  onClose: () => void
  resumeName?: string
}

function makePendingHost(overrides?: Partial<PendingHostState>): PendingHostState {
  return {
    id: 1,
    name: 'dev-machine',
    status: 'pending',
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    ...overrides,
  }
}

function makeProps(overrides?: Partial<WizardProps>): WizardProps {
  return {
    isCreating: false,
    isProvisioning: false,
    provisionError: null,
    pendingHost: makePendingHost(),
    onCreateHost: mock(() => Promise.resolve(null)),
    onVerify: mock(() => Promise.resolve(null)),
    onDiscard: mock(() => undefined),
    onClose: mock(() => undefined),
    ...overrides,
  }
}

const TAKEN: ServerFailureCopy = { message: 'A host with this name already exists. Choose another name.', field: 'name' }

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, settle: (value: T) => act(async () => { resolve(value); await promise }) }
}

async function enterHostName(user: TestUser, value = 'dev-machine') {
  await user.type(screen.getByLabelText('Host Name'), value)
}

beforeEach(() => {
  seedSession('admin')
})

describe('AddHostWizard', () => {
  describe('initial render', () => {
    it('renders the Host step by default', () => {
      render(<AddHostWizard {...makeProps()} />)
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('shows the Host Name field on the Host step', () => {
      render(<AddHostWizard {...makeProps()} />)
      expect(screen.getByLabelText('Host Name')).toBeDefined()
    })

    it('offers no capability checkboxes, and points ZFS to the Hosts page', () => {
      render(<AddHostWizard {...makeProps()} />)
      expect(screen.queryByLabelText('Docker capability')).toBeNull()
      expect(screen.queryByLabelText('ZFS capability')).toBeNull()
      expect(screen.getByText("The agent manages Docker on this host. To read a machine's ZFS pools, add it under ZFS nodes on the Hosts page.")).toBeDefined()
    })

    it('Next is on before a host name is entered', () => {
      render(<AddHostWizard {...makeProps()} />)
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
    })

    it('shows stepper with correct steps', () => {
      render(<AddHostWizard {...makeProps()} />)
      expect(screen.getByText('Host')).toBeDefined()
      expect(screen.getByText('Compose File')).toBeDefined()
      expect(screen.getByText('Configuration')).toBeDefined()
      expect(screen.getByText('Verify Connection')).toBeDefined()
      expect(screen.queryByText('ZFS Setup')).toBeNull()
    })
  })

  describe('step navigation', () => {
    it('advances from Host to Compose File when Next is clicked', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose')).toBeDefined()
    })

    it('advances from Host to Compose File when Next is activated from the keyboard', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await activateWithKey(user, screen.getByRole('button', { name: 'Next' }), '{Enter}')
      expect(screen.getByTestId('step-compose')).toBeDefined()
    })

    it('creates the pending host when entering the Compose File step', async () => {
      const user = setupUser()
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await enterHostName(user, '  dev-machine  ')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(onCreateHost).toHaveBeenCalledWith('dev-machine', { docker: true })
    })

    it('shows Back button after advancing past first step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByRole('button', { name: 'Back' })).toBeDefined()
    })

    it('goes back to Host when Back is clicked from Compose step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('goes back to Host when Back is activated from the keyboard', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await activateWithKey(user, screen.getByRole('button', { name: 'Back' }), '{Enter}')
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('advances to Configuration from Compose File', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      // Host → Compose
      await user.click(screen.getByRole('button', { name: 'Next' }))
      // Compose → Configuration
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-env')).toBeDefined()
    })

    it('advances to Verify Connection from Configuration', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      // Host → Compose → Configuration → Verify
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
    })

    it('does not show Next button on Verify Connection step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.queryByRole('button', { name: 'Next' })).toBeNull()
    })
  })

  describe('Verify Connection step', () => {
    async function navigateToVerify(user: TestUser, name = 'dev-machine') {
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user, name)
      // Host → Compose → Configuration → Verify
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
    }

    it('shows the agent host and port fields with the port defaulting to 9090', async () => {
      const user = setupUser()
      await navigateToVerify(user)
      expect(screen.getByLabelText('Agent host or IP')).toBeDefined()
      const port = screen.getByLabelText('Agent port') as HTMLInputElement
      expect(port.value).toBe('9090')
    })

    it('Verify Connection is on with the host empty, and pressing it asks for the host', async () => {
      const user = setupUser()
      await navigateToVerify(user)
      const btn = screen.getByRole('button', { name: 'Verify Connection' })
      expect(btn.hasAttribute('disabled')).toBe(false)
      await user.click(btn)
      expect((await screen.findByRole('alert')).textContent).toBe('Enter the host name or IP address of the agent.')
      expect(document.activeElement).toBe(screen.getByLabelText('Agent host or IP'))
    })

    it.each(['99999', 'abc'])('asks for a valid port when Verify Connection is pressed with %p', async (port) => {
      const user = setupUser()
      await navigateToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), port)
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a port from 1 to 65535.')
    })

    it('Next is disabled on the Compose step while the keypair has not been created', async () => {
      const user = setupUser()
      const view = render(<AddHostWizard {...makeProps({ pendingHost: null })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      // isCreating turns on only after the Next click lands (the create call), like the real flow.
      view.rerender(<AddHostWizard {...makeProps({ pendingHost: null, isCreating: true })} />)
      expect(screen.getByTestId('step-compose-loading')).toBeDefined()
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true)
    })

    it('composes a plain-HTTP URL from the host and port when Verify Connection is clicked', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user, '  dev-machine  ')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '  192.168.1.10  ')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), '9191')
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      expect(onVerify).toHaveBeenCalledTimes(1)
      expect(onVerify).toHaveBeenCalledWith(1, 'http://192.168.1.10:9191')
    })

    it('calls onVerify when Verify Connection is activated from the keyboard', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await activateWithKey(user, screen.getByRole('button', { name: 'Verify Connection' }), ' ')
      expect(onVerify).toHaveBeenCalledWith(1, 'http://192.168.1.10:9090')
    })

    it('accepts a bracketed IPv6 literal and keeps the brackets in the composed URL', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      // A doubled [[ is user-event keyboard escaping for a literal bracket.
      await user.type(screen.getByLabelText('Agent host or IP'), '[[2001:db8::1]')
      expect(screen.getByRole('button', { name: 'Verify Connection' }).hasAttribute('disabled')).toBe(false)
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      expect(onVerify).toHaveBeenCalledWith(1, 'http://[2001:db8::1]:9090')
    })

    it('still rejects a bare unbracketed IPv6 host whose colons cannot be a hostname', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '2001:db8::1')
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      expect(onVerify).not.toHaveBeenCalled()
    })

    it('never produces an HTTPS URL, whatever the operator types', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      // A scheme typed into the host field is rejected as an invalid hostname.
      await user.type(screen.getByLabelText('Agent host or IP'), 'https://192.168.1.10')
      await user.click(screen.getByRole('button', { name: 'Verify Connection' }))
      expect(onVerify).not.toHaveBeenCalled()
    })

    it('does not call onVerify when isProvisioning is true', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      const { rerender } = render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      rerender(<AddHostWizard {...makeProps({ onVerify, isProvisioning: true })} />)
      const btn = screen.getByRole('button', { name: /Verifying/ })
      expect(btn.hasAttribute('disabled')).toBe(true)
      await user.click(btn)
      expect(onVerify).not.toHaveBeenCalled()
    })

    it('shows a Verifying loading state, a Close action and the line that the run carries on while provisioning', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ isProvisioning: true })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByRole('button', { name: /Verifying/ })).toBeDefined()
      expect(screen.queryByRole('button', { name: 'Verify Connection' })).toBeNull()
      expect(screen.getByTestId('close-while-verifying').textContent).toBe('Close')
      expect(VERIFY_KEEPS_RUNNING_MESSAGE).toBe(
        "Verification keeps running if you close this. The result shows on this host's row under Docker hosts.",
      )
      expect(screen.getByRole('status').textContent).toBe(VERIFY_KEEPS_RUNNING_MESSAGE)
    })

    it.each([
      ['a click', (user: TestUser, button: HTMLElement) => user.click(button)],
      ['the keyboard', (user: TestUser, button: HTMLElement) => activateWithKey(user, button, ' ')],
    ])('Close while verifying asks the parent to close, on %s, and discards nothing', async (_label, activate) => {
      const user = setupUser()
      const onClose = mock(() => undefined)
      const onDiscard = mock(() => undefined)
      render(<AddHostWizard {...makeProps({ onClose, onDiscard, isProvisioning: true })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await activate(user, screen.getByTestId('close-while-verifying'))
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onDiscard).not.toHaveBeenCalled()
    })

    it('does not show a pubkey display on the verify step: the key lives in the compose', async () => {
      const user = setupUser()
      await navigateToVerify(user)
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.queryByTestId('pubkey-display')).toBeNull()
    })

    it('shows the provisioning error with a re-run provisioning action on failure', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ provisionError: { message: 'TLS provisioning failed: the agent did not become healthy over HTTPS.', retryUseless: false } })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('rerun-provisioning')).toBeDefined()
      expect(screen.getByText(/TLS provisioning failed/)).toBeDefined()
    })

    it('does not show the re-run action when there is no provisioning error', async () => {
      const user = setupUser()
      await navigateToVerify(user)
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.queryByTestId('rerun-provisioning')).toBeNull()
    })
  })

  describe('compose generation', () => {
    it('bakes the host name into AGENT_HOST_NAME in the compose snippet', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user, 'my-host')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      const composeStep = screen.getByTestId('step-compose')
      expect(composeStep.textContent).toContain('AGENT_HOST_NAME: my-host')
    })

    it('bakes the trimmed host name into AGENT_HOST_NAME, the audience the agent matches against the managed host', async () => {
      const user = setupUser()
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await enterHostName(user, '  my-host  ')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(onCreateHost).toHaveBeenCalledWith('my-host', { docker: true })
      expect(screen.getByTestId('step-compose').textContent).toMatch(/AGENT_HOST_NAME: my-host$/m)
    })

    it('references the key in the compose without embedding it, and puts the real key in the .env', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      const composeStep = screen.getByTestId('step-compose')
      expect(composeStep.textContent).toContain('AGENT_TRUSTED_PUBKEY: ${AGENT_TRUSTED_PUBKEY}')
      expect(composeStep.textContent).not.toContain('wizard-key-x')
      expect(composeStep.textContent).not.toContain('"kty"')
      // Advance to Configuration: the .env carries the real key.
      await user.click(screen.getByRole('button', { name: 'Next' }))
      const envStep = screen.getByTestId('step-env')
      expect(envStep.textContent).toContain('AGENT_TRUSTED_PUBKEY={"kty":"OKP","crv":"Ed25519","x":"wizard-key-x"}')
    })

    it('shows a keypair spinner on the Compose step only while creation is in flight', async () => {
      const user = setupUser()
      const view = render(<AddHostWizard {...makeProps({ pendingHost: null })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      view.rerender(<AddHostWizard {...makeProps({ pendingHost: null, isCreating: true })} />)
      const loading = screen.getByTestId('step-compose-loading')
      expect(loading.textContent).toContain("Generating this host's keypair")
      expect(loading.querySelector('pre')).toBeNull()
    })

    it('shows an idle line on the Compose step when creation has not started', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ pendingHost: null })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByText('The keypair is generated when you reach this step.')).toBeDefined()
      expect(screen.queryByTestId('step-compose-loading')).toBeNull()
    })

    it('shows the create error without a spinner on the Compose step when creation failed', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ pendingHost: null, onCreateHost: mock(() => Promise.resolve({ message: 'Failed to generate agent keypair: disk full', field: null })) })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect((await screen.findByText(/Failed to generate agent keypair/)).closest('[data-slot="alert"]')).not.toBeNull()
      expect(screen.queryByTestId('step-compose-loading')).toBeNull()
      expect(screen.queryByText('The keypair is generated when you reach this step.')).toBeNull()
    })

    it('shows a refusal of a field other than the name in the Compose step alert', async () => {
      const user = setupUser()
      const refusal = { message: 'The value for "Capabilities" was not accepted. Check it and try again.', field: 'capabilities' }
      render(<AddHostWizard {...makeProps({ pendingHost: null, onCreateHost: mock(() => Promise.resolve(refusal)) })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect((await screen.findByText(refusal.message)).closest('[data-slot="alert"]')).not.toBeNull()
      expect(screen.queryByTestId('step-host-name')).toBeNull()
      expect(screen.queryByText('The keypair is generated when you reach this step.')).toBeNull()
    })
  })

  describe('error display', () => {
    it('shows the provisioning error with a re-run action on the verify step when provisionError is set', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ provisionError: { message: 'Connection refused', retryUseless: false } })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByText('Connection refused')).toBeDefined()
      expect(screen.getByTestId('rerun-provisioning')).toBeDefined()
    })

    it('links the runbook recovery steps when the failure names a section', async () => {
      const user = setupUser()
      render(
        <AddHostWizard
          {...makeProps({
            provisionError: {
              message: 'No pinned certificate for this host.',
              retryUseless: true,
              docAnchor: 'agent-tls-recovery-the-manager-lost-it',
            },
          })}
        />,
      )
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByText('No pinned certificate for this host.')).toBeDefined()
      expect(screen.getByRole('link', { name: 'TLS recovery steps' }).getAttribute('href')).toBe(
        'https://github.com/jaredglaser/homelab-manager/blob/main/self-hosting/README.md#agent-tls-recovery-the-manager-lost-it',
      )
    })

    it('does not show an error alert when nothing was refused and provisionError is null', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })

  describe('Reset', () => {
    it('resets back to the Host step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      // Advance to Compose File
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose')).toBeDefined()
      // Reset
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('discards the pending host on reset', async () => {
      const user = setupUser()
      const onDiscard = mock(() => undefined)
      render(<AddHostWizard {...makeProps({ onDiscard })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect(onDiscard).toHaveBeenCalledTimes(1)
    })

    it('discards the pending host when Reset is activated from the keyboard', async () => {
      const user = setupUser()
      const onDiscard = mock()
      render(<AddHostWizard {...makeProps({ onDiscard })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await activateWithKey(user, screen.getByRole('button', { name: 'Reset' }), '{Enter}')
      expect(onDiscard).toHaveBeenCalledTimes(1)
    })

    it('clears the host name on reset', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user, 'dev-machine')
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect((screen.getByLabelText('Host Name') as HTMLInputElement).value).toBe('')
    })

    it('clears the agent host and restores the default port', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '10.0.0.5')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), '8080')
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.getByLabelText<HTMLInputElement>('Agent host or IP').value).toBe('')
      expect(screen.getByLabelText<HTMLInputElement>('Agent port').value).toBe('9090')
    })

    it('Reset button is disabled while creating or provisioning', () => {
      render(<AddHostWizard {...makeProps({ isCreating: true })} />)
      const resetBtn = screen.getByRole('button', { name: 'Reset' })
      expect(resetBtn.hasAttribute('disabled')).toBe(true)
    })
  })

  describe('Close', () => {
    it('asks the parent to close and discards nothing', async () => {
      const user = setupUser()
      const onClose = mock(() => undefined)
      const onDiscard = mock(() => undefined)
      render(<AddHostWizard {...makeProps({ onClose, onDiscard })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onDiscard).not.toHaveBeenCalled()
    })

    it('is disabled while the host is being created', () => {
      render(<AddHostWizard {...makeProps({ isCreating: true })} />)
      expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(true)
    })

    it('stays enabled while a verification runs, and Back and Reset do not', async () => {
      const user = setupUser()
      const onClose = mock(() => undefined)
      const view = render(<AddHostWizard {...makeProps({ onClose })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      view.rerender(<AddHostWizard {...makeProps({ onClose, isProvisioning: true })} />)
      for (const name of ['Back', 'Reset']) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  describe('finishing a half-set-up host', () => {
    it('opens on the Compose File step with that host\'s files, and creates nothing', async () => {
      const user = setupUser()
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ resumeName: 'dev-machine', onCreateHost })} />)
      expect(screen.getByTestId('step-compose').textContent).toContain('AGENT_HOST_NAME: dev-machine')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-env').textContent).toContain('wizard-key-x')
      expect(onCreateHost).not.toHaveBeenCalled()
    })

    it('shows the loading line and keeps Next off until the host\'s key has loaded', () => {
      const view = render(<AddHostWizard {...makeProps({ resumeName: 'dev-machine', pendingHost: null, isCreating: true })} />)
      expect(screen.getByTestId('step-compose-loading')).toBeDefined()
      view.rerender(<AddHostWizard {...makeProps({ resumeName: 'dev-machine', pendingHost: null })} />)
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true)
      view.rerender(<AddHostWizard {...makeProps({ resumeName: 'dev-machine' })} />)
      expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(false)
    })

    it('shows the host name on the Host step when the user goes back', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ resumeName: 'dev-machine' })} />)
      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByLabelText<HTMLInputElement>('Host Name').value).toBe('dev-machine')
    })

    it('clears the name and discards the host on Reset', async () => {
      const user = setupUser()
      const onDiscard = mock(() => undefined)
      render(<AddHostWizard {...makeProps({ resumeName: 'dev-machine', onDiscard })} />)
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect(onDiscard).toHaveBeenCalledTimes(1)
      expect(screen.getByLabelText<HTMLInputElement>('Host Name').value).toBe('')
    })
  })

  describe('input validation', () => {
    const nextButton = () => screen.getByRole('button', { name: 'Next' })
    const verifyButton = () => screen.getByRole('button', { name: 'Verify Connection' })

    async function advanceToVerify(user: TestUser) {
      await user.click(nextButton())
      await user.click(nextButton())
      await user.click(nextButton())
      expect(screen.getByTestId('step-verify')).toBeDefined()
    }

    const HOST_NAME_CHARACTERS_MESSAGE = 'Use only letters, numbers, hyphens and underscores. Spaces are not allowed.'

    it('keeps Next on with an empty name, and pressing it shows the name message, focuses the field and stays on the step', async () => {
      const onCreateHost = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      expect(nextButton().hasAttribute('disabled')).toBe(false)
      expect(screen.queryByRole('alert')).toBeNull()
      await user.click(nextButton())
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this host.')
      expect(document.activeElement).toBe(screen.getByLabelText('Host Name'))
      expect(screen.getByTestId('step-host-name')).toBeDefined()
      expect(onCreateHost).not.toHaveBeenCalled()
    })

    it('runs the same check for Enter in the name field, and sends nothing for a bad name', async () => {
      const onCreateHost = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await user.type(screen.getByLabelText('Host Name'), '   {Enter}')
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this host.')
      expect(onCreateHost).not.toHaveBeenCalled()
      await user.type(screen.getByLabelText('Host Name'), 'dev-box{Enter}')
      await waitFor(() => expect(onCreateHost).toHaveBeenCalledWith('dev-box', { docker: true }))
    })

    it('clears the message from Next as a valid name is typed, without leaving the field', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await user.click(nextButton())
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this host.')
      const input = screen.getByLabelText('Host Name')
      await user.type(input, 'dev-box')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(document.activeElement).toBe(input)
    })

    it.each(['my host', 'nas.local'])('shows the message for the host name %p on leaving the field, and Next does not advance', async (value) => {
      const onCreateHost = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await user.type(screen.getByLabelText('Host Name'), value)
      expect(screen.queryByRole('alert')).toBeNull()
      await user.tab()
      expect((await screen.findByRole('alert')).textContent).toBe(HOST_NAME_CHARACTERS_MESSAGE)
      expect(screen.getByLabelText('Host Name').getAttribute('aria-invalid')).toBe('true')
      await user.click(nextButton())
      expect(onCreateHost).not.toHaveBeenCalled()
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('updates the message live once the field has been left', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      const input = screen.getByLabelText('Host Name')
      await user.type(input, 'my host')
      await user.tab()
      await screen.findByText(HOST_NAME_CHARACTERS_MESSAGE)
      await user.clear(input)
      await screen.findByText('Enter a name for this host.')
      await user.type(input, 'my-host')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(input.getAttribute('aria-invalid')).toBe('false')
    })

    it('rejects a host name longer than the server allows', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await user.click(screen.getByLabelText('Host Name'))
      await user.paste('x'.repeat(101))
      await user.tab()
      expect((await screen.findByRole('alert')).textContent).toBe('Use 100 characters or fewer.')
    })

    it('checks a value put in a field the user is not in, such as autofill, when Next is pressed', async () => {
      const onCreateHost = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      const input = screen.getByLabelText('Host Name')
      expect(document.activeElement).not.toBe(input)
      fireEvent.change(input, { target: { value: 'my host' } })
      expect(screen.queryByRole('alert')).toBeNull()
      await user.click(nextButton())
      expect((await screen.findByRole('alert')).textContent).toBe(HOST_NAME_CHARACTERS_MESSAGE)
      expect(onCreateHost).not.toHaveBeenCalled()
      fireEvent.change(input, { target: { value: 'dev-box' } })
      await user.click(nextButton())
      expect(onCreateHost).toHaveBeenCalledWith('dev-box', { docker: true })
    })

    it('sends the host name without the spaces around it', async () => {
      const onCreateHost = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await user.type(screen.getByLabelText('Host Name'), '  dev-box  ')
      await user.tab()
      expect(screen.queryByRole('alert')).toBeNull()
      await user.click(nextButton())
      expect(onCreateHost).toHaveBeenCalledWith('dev-box', { docker: true })
    })

    it('returns to the first step with a taken name under the field, clears it as the name is typed, and sends the same name again from Next', async () => {
      const create = deferred<ServerFailureCopy | null>()
      const onCreateHost = mock(() => create.promise)
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ pendingHost: null, onCreateHost })} />)
      await enterHostName(user, 'dev-box')
      await user.click(nextButton())
      expect(screen.queryByTestId('step-host-name')).toBeNull()
      await create.settle(TAKEN)
      expect((await screen.findByRole('alert')).textContent).toBe('A host with this name already exists. Choose another name.')
      const input = screen.getByLabelText<HTMLInputElement>('Host Name')
      expect(screen.getByTestId('step-host-name')).toBeDefined()
      expect(input.value).toBe('dev-box')
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(input)
      expect(nextButton().hasAttribute('disabled')).toBe(false)

      await user.type(input, '-2')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(document.activeElement).toBe(input)
      await user.type(input, '{Backspace}{Backspace}')
      onCreateHost.mockImplementation(() => Promise.resolve(null))
      await user.click(nextButton())
      expect(onCreateHost).toHaveBeenCalledTimes(2)
      expect(onCreateHost).toHaveBeenLastCalledWith('dev-box', { docker: true })
      expect(screen.queryByTestId('step-host-name')).toBeNull()
    })

    it('shows the same refusal again after an attempt in between succeeded', async () => {
      const onCreateHost = mock(() => Promise.resolve<ServerFailureCopy | null>(TAKEN))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onCreateHost })} />)
      await enterHostName(user, 'dev-box')
      await user.click(nextButton())
      await screen.findByRole('alert')
      onCreateHost.mockImplementation(() => Promise.resolve(null))
      await user.click(nextButton())
      expect(screen.getByTestId('step-compose')).toBeDefined()
      expect(screen.queryByRole('alert')).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.queryByRole('alert')).toBeNull()
      onCreateHost.mockImplementation(() => Promise.resolve(TAKEN))
      await user.click(nextButton())
      expect((await screen.findByRole('alert')).textContent).toBe('A host with this name already exists. Choose another name.')
      expect(screen.getByTestId('step-host-name')).toBeDefined()
      expect(onCreateHost).toHaveBeenCalledTimes(3)
    })

    it('drops a refused name on Reset', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ pendingHost: null, onCreateHost: mock(() => Promise.resolve(TAKEN)) })} />)
      await enterHostName(user, 'dev-box')
      await user.click(nextButton())
      await screen.findByRole('alert')
      await user.click(screen.getByRole('button', { name: 'Reset' }))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByLabelText<HTMLInputElement>('Host Name').value).toBe('')
    })

    it('sends one create when Next is pressed again before the wizard has left the step', async () => {
      const user = setupUser()
      let presses = 0
      let pressAgain: () => void = () => undefined
      // The second press lands while the first create is being sent, before the render that leaves the step.
      const onCreateHost = mock(() => {
        presses += 1
        if (presses === 1) pressAgain()
        return new Promise<ServerFailureCopy | null>(() => undefined)
      })
      render(<AddHostWizard {...makeProps({ pendingHost: null, onCreateHost })} />)
      await enterHostName(user)
      const next = nextButton()
      pressAgain = () => { next.click() }
      await user.click(next)
      expect(await screen.findByText('The keypair is generated when you reach this step.')).toBeDefined()
      expect(onCreateHost).toHaveBeenCalledTimes(1)
    })

    it('sends one verify when Verify Connection is pressed twice and Enter is hit before the first settles', async () => {
      const verify = deferred<ServerFailureCopy | null>()
      const onVerify = mock(() => verify.promise)
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onVerify, isProvisioning: false })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.click(verifyButton())
      await user.click(verifyButton())
      await user.type(screen.getByLabelText('Agent host or IP'), '{Enter}')
      await verify.settle(null)
      expect(onVerify).toHaveBeenCalledTimes(1)
    })

    it('puts an agent address the server refused under the agent host field', async () => {
      const refusal = { message: 'The value for "Agent host or IP" was not accepted. Check it and try again.', field: 'agentUrl' }
      const onVerify = mock(() => Promise.resolve<ServerFailureCopy | null>(refusal))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.click(verifyButton())
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe(refusal.message)
      expect(screen.getByLabelText('Agent host or IP').getAttribute('aria-invalid')).toBe('true')
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Agent host or IP')))
      await user.type(screen.getByLabelText('Agent host or IP'), '1')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    })

    it('asks for a host name when the field is left empty', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await user.click(screen.getByLabelText('Host Name'))
      await user.tab()
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this host.')
    })

    it.each([
      ['http://nas.local', 'Enter only a host name or IP address, without http:// or a port.'],
      ['256.256.256.256', 'This is not a valid host name or IP address.'],
    ])('explains what is wrong with the agent host %p and does not verify', async (value, message) => {
      const onVerify = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), value)
      await user.tab()
      expect((await screen.findByRole('alert')).textContent).toBe(message)
      await user.click(verifyButton())
      expect(onVerify).not.toHaveBeenCalled()
    })

    it('shows both agent messages from Verify Connection and clears them as they are fixed', async () => {
      const onVerify = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.clear(screen.getByLabelText('Agent port'))
      expect(verifyButton().hasAttribute('disabled')).toBe(false)
      await user.click(verifyButton())
      await screen.findByText('Enter the host name or IP address of the agent.')
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
        'Enter the host name or IP address of the agent.',
        'Enter a port from 1 to 65535.',
      ])
      expect(document.activeElement).toBe(screen.getByLabelText('Agent host or IP'))
      expect(onVerify).not.toHaveBeenCalled()
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.type(screen.getByLabelText('Agent port'), '9090')
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      await user.type(screen.getByLabelText('Agent port'), '{Enter}')
      expect(onVerify).toHaveBeenCalledWith(1, 'http://192.168.1.10:9090')
    })

    it('explains an agent port that is out of range', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), '70000')
      await user.tab()
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a port from 1 to 65535.')
    })

    it('keeps what was typed on a step through Back', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), 'http://nas')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), '91')
      await user.click(screen.getByRole('button', { name: 'Back' }))
      await user.click(nextButton())
      expect(screen.getByLabelText<HTMLInputElement>('Agent host or IP').value).toBe('http://nas')
      expect(screen.getByLabelText<HTMLInputElement>('Agent port').value).toBe('91')
      for (let i = 0; i < 3; i++) await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByLabelText<HTMLInputElement>('Host Name').value).toBe('dev-machine')
    })

    it('keeps Next disabled on the Compose step until the keypair exists, even when nothing is in flight', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ pendingHost: null })} />)
      await enterHostName(user)
      await user.click(nextButton())
      expect(screen.getByText('The keypair is generated when you reach this step.')).toBeDefined()
      expect(nextButton().hasAttribute('disabled')).toBe(true)
    })

    it('keeps Next disabled on the Compose step while the keypair is being created, even though one exists', async () => {
      const user = setupUser()
      const view = render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(nextButton())
      expect(nextButton().hasAttribute('disabled')).toBe(false)
      view.rerender(<AddHostWizard {...makeProps({ isCreating: true })} />)
      expect(screen.getByTestId('step-compose-loading')).toBeDefined()
      expect(nextButton().hasAttribute('disabled')).toBe(true)
    })

    it('disables Back while the keypair is being created', async () => {
      const user = setupUser()
      const view = render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(nextButton())
      expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(false)
      view.rerender(<AddHostWizard {...makeProps({ isCreating: true })} />)
      expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true)
    })

    it('disables Back and Reset while provisioning', async () => {
      const user = setupUser()
      const view = render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await advanceToVerify(user)
      expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(false)
      expect(screen.getByRole('button', { name: 'Reset' }).hasAttribute('disabled')).toBe(false)
      view.rerender(<AddHostWizard {...makeProps({ isProvisioning: true })} />)
      expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: 'Reset' }).hasAttribute('disabled')).toBe(true)
    })

    async function verifyWith(host: string, port = '9090') {
      const onVerify = mock(() => Promise.resolve(null))
      const user = setupUser()
      render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      if (host) await user.type(screen.getByLabelText('Agent host or IP'), host.replaceAll('[', '[['))
      await user.clear(screen.getByLabelText('Agent port'))
      if (port) await user.type(screen.getByLabelText('Agent port'), port)
      expect(verifyButton().hasAttribute('disabled')).toBe(false)
      await user.click(verifyButton())
      return onVerify
    }

    it.each(['0', '65536', '80.5', ''])('refuses the port %p', async (port) => {
      const onVerify = await verifyWith('192.168.1.10', port)
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a port from 1 to 65535.')
      expect(onVerify).not.toHaveBeenCalled()
    })

    it.each(['1', '65535'])('accepts the port %p', async (port) => {
      const onVerify = await verifyWith('192.168.1.10', port)
      expect(onVerify).toHaveBeenCalledWith(1, `http://192.168.1.10:${port}`)
    })

    it.each(['host name', 'host/path', 'host:9090', '[zzz]', '[2001:db8::1', '2001:db8::1]', '   '])('refuses the agent host %p', async (host) => {
      const onVerify = await verifyWith(host)
      await screen.findByRole('alert')
      expect(onVerify).not.toHaveBeenCalled()
    })

    it.each(['localhost', 'nas.home.lan', 'my_host-2', '10.0.0.5', '[::1]'])('verifies the valid agent host %p', async (host) => {
      const onVerify = await verifyWith(host)
      expect(onVerify).toHaveBeenCalledWith(1, `http://${host}:9090`)
    })

    it('keeps Verify Connection disabled and calls nothing once the pending host is gone', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      const view = render(<AddHostWizard {...makeProps({ onVerify })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      expect(verifyButton().hasAttribute('disabled')).toBe(false)
      view.rerender(<AddHostWizard {...makeProps({ onVerify, pendingHost: null })} />)
      expect(verifyButton().hasAttribute('disabled')).toBe(true)
      await user.click(verifyButton())
      await user.type(screen.getByLabelText('Agent host or IP'), '{Enter}')
      expect(onVerify).not.toHaveBeenCalled()
    })

    it('verifies the pending host it was given, once the Compose step has created it', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<AddHostWizard {...makeProps({ onVerify, onCreateHost, pendingHost: makePendingHost({ id: 42 }) })} />)
      await enterHostName(user)
      await advanceToVerify(user)
      expect(onCreateHost).toHaveBeenCalledTimes(1)
      await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
      await user.click(verifyButton())
      expect(onVerify).toHaveBeenCalledWith(42, 'http://192.168.1.10:9090')
    })

    describe('Re-run provisioning', () => {
      const failure = { message: 'Connection refused', retryUseless: false }

      async function openFailedVerify(user: TestUser, onVerify: ReturnType<typeof mock>) {
        const view = render(<AddHostWizard {...makeProps({ onVerify, provisionError: failure })} />)
        await enterHostName(user)
        await advanceToVerify(user)
        return view
      }

      it('calls onVerify with the composed URL when clicked', async () => {
        const user = setupUser()
        const onVerify = mock(() => Promise.resolve(null))
        await openFailedVerify(user, onVerify)
        await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
        await user.click(screen.getByTestId('rerun-provisioning'))
        expect(onVerify).toHaveBeenCalledTimes(1)
        expect(onVerify).toHaveBeenCalledWith(1, 'http://192.168.1.10:9090')
      })

      it('does nothing while the agent host is empty', async () => {
        const user = setupUser()
        const onVerify = mock(() => Promise.resolve(null))
        await openFailedVerify(user, onVerify)
        await user.click(screen.getByTestId('rerun-provisioning'))
        expect(onVerify).not.toHaveBeenCalled()
      })

      it('does nothing while the agent port is invalid', async () => {
        const user = setupUser()
        const onVerify = mock(() => Promise.resolve(null))
        await openFailedVerify(user, onVerify)
        await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
        await user.clear(screen.getByLabelText('Agent port'))
        await user.type(screen.getByLabelText('Agent port'), '99999')
        await user.click(screen.getByTestId('rerun-provisioning'))
        expect(onVerify).not.toHaveBeenCalled()
      })

      it('does nothing once the pending host is gone', async () => {
        const user = setupUser()
        const onVerify = mock(() => Promise.resolve(null))
        const view = await openFailedVerify(user, onVerify)
        await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
        view.rerender(<AddHostWizard {...makeProps({ onVerify, provisionError: failure, pendingHost: null })} />)
        await user.click(screen.getByTestId('rerun-provisioning'))
        expect(onVerify).not.toHaveBeenCalled()
      })

      it('is disabled while provisioning', async () => {
        const user = setupUser()
        const onVerify = mock(() => Promise.resolve(null))
        const view = await openFailedVerify(user, onVerify)
        await user.type(screen.getByLabelText('Agent host or IP'), '192.168.1.10')
        view.rerender(<AddHostWizard {...makeProps({ onVerify, provisionError: failure, isProvisioning: true })} />)
        expect(screen.getByTestId('rerun-provisioning').hasAttribute('disabled')).toBe(true)
        await user.click(screen.getByTestId('rerun-provisioning'))
        expect(onVerify).not.toHaveBeenCalled()
      })
    })

    describe('Verify step while provisioning', () => {
      it('disables both agent fields and shows the step\'s Close only while provisioning', async () => {
        const user = setupUser()
        const view = render(<AddHostWizard {...makeProps()} />)
        await enterHostName(user)
        await advanceToVerify(user)
        expect(screen.getByLabelText<HTMLInputElement>('Agent host or IP').disabled).toBe(false)
        expect(screen.getByLabelText<HTMLInputElement>('Agent port').disabled).toBe(false)
        expect(screen.queryAllByTestId('close-while-verifying').length).toBe(0)
        view.rerender(<AddHostWizard {...makeProps({ isProvisioning: true })} />)
        expect(screen.getByLabelText<HTMLInputElement>('Agent host or IP').disabled).toBe(true)
        expect(screen.getByLabelText<HTMLInputElement>('Agent port').disabled).toBe(true)
        expect(screen.getByTestId('close-while-verifying').textContent).toBe('Close')
      })

      it('shows the re-run hint only when retrying can help', async () => {
        const user = setupUser()
        const view = render(<AddHostWizard {...makeProps({ provisionError: { message: 'Connection refused', retryUseless: false } })} />)
        await enterHostName(user)
        await advanceToVerify(user)
        expect(screen.getByText('Use Re-run provisioning below.')).toBeDefined()
        view.rerender(<AddHostWizard {...makeProps({ provisionError: { message: 'Connection refused', retryUseless: true } })} />)
        expect(screen.getByText('Connection refused')).toBeDefined()
        expect(screen.queryAllByText('Use Re-run provisioning below.').length).toBe(0)
      })
    })

  })

  describe('compose/env error fallbacks', () => {
    it('shows docker-compose.yml in the Compose File step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      const composeStep = screen.getByTestId('step-compose')
      expect(composeStep).toBeDefined()
      const preElements = composeStep.querySelectorAll('pre')
      expect(preElements.length).toBe(1)
      expect(within(composeStep).getByRole('button', { name: 'Copy docker-compose.yml' })).toBeDefined()
      expect(within(composeStep).queryByRole('button', { name: WRAP_LINES_LABEL })).toBeNull()
    })

    it('shows .env in the Configuration step', async () => {
      const user = setupUser()
      render(<AddHostWizard {...makeProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      const envStep = screen.getByTestId('step-env')
      expect(envStep).toBeDefined()
      const preElements = envStep.querySelectorAll('pre')
      expect(preElements.length).toBe(1)
      expect(within(envStep).getByRole('button', { name: 'Copy .env' })).toBeDefined()
      expect(within(envStep).queryByRole('button', { name: WRAP_LINES_LABEL })).toBeNull()
    })
  })
})
