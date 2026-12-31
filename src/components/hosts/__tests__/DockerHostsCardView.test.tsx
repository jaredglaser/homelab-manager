import { useState } from 'react'
import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { seedSession } from '@/lib/test/session'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { setupUser, activateWithKey, type TestUser } from '@/lib/test/user-event'
import {
  ADD_DOCKER_HOST_LABEL,
  AgentChannelNotice,
  DOCKER_HOSTS_HEADING,
  DockerHostsCardView,
  NO_DOCKER_HOSTS_MESSAGE,
  bucketHostsByAgentChannel,
} from '@/components/hosts/DockerHostsCardView'
import type { AddHostDialogState, DockerHostsCardViewProps } from '@/components/hosts/DockerHostsCardView'
import { AGENT_UPDATE_AVAILABLE_MESSAGE } from '@/components/hosts/DockerHostRow'
import { PLAINTEXT_ENROLL_CONFIRM_LABEL, PLAINTEXT_ENROLL_TITLE, plaintextEnrollMessage } from '@/components/hosts/HostDialogs'
import { VERIFY_KEEPS_RUNNING_MESSAGE } from '@/components/hosts/wizard-steps/VerifyConnectionStep'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { AGENT_ZFS_MOVED_MESSAGE } from '@/lib/zfs/node-state'

const makeHost = (overrides?: Partial<AgentInventoryEntry>): AgentInventoryEntry => ({
  id: 1,
  name: 'server1',
  agentUrl: 'http://192.168.1.10:9090',
  capabilities: { docker: true, zfs: false },
  pending: false,
  status: 'online',
  version: '1.2.3',
  agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:latest',
  agentImageTag: 'latest',
  agentImageDigest: null,
  agentOutOfDate: false,
  failure: null,
  update: null,
  enrollment: null,
  checkedAt: '2024-01-01T00:00:00.000Z',
  ...overrides,
})

const ADD_OPEN: AddHostDialogState = { key: 1, resume: null }

function makeProps(overrides?: Partial<DockerHostsCardViewProps>): DockerHostsCardViewProps {
  return {
    agents: [],
    isLoading: false,
    isError: false,
    onRetry: mock(() => undefined),
    updatingHostIds: new Set<number>(),
    enrollingHostIds: new Set<number>(),
    feedbackByHost: {},
    zfsNodes: [],
    onUpdateAgent: mock(() => undefined),
    addDialog: null,
    onOpenAdd: mock(() => undefined),
    onFinishSetup: mock(() => undefined),
    onCloseAdd: mock(() => undefined),
    isCreating: false,
    isProvisioning: false,
    provisionError: null,
    pendingHost: {
      id: 1,
      name: 'server1',
      status: 'pending',
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'wizard-key-x' },
    },
    onCreateHost: mock(() => Promise.resolve(null)),
    onVerify: mock(() => Promise.resolve(null)),
    onRemove: mock(() => Promise.resolve(null)),
    removingHostId: null,
    onUpdate: mock(() => Promise.resolve(null)),
    isUpdating: false,
    onHealthCheck: mock(() => undefined),
    checkingHostIds: new Set<number>(),
    onViewKeypair: mock(() => undefined),
    keypairLoading: false,
    onRotateKeypair: mock(() => undefined),
    keypairRotating: false,
    keypairJwkJson: null,
    onRotateTls: mock(() => undefined),
    plaintextConfirmHost: null,
    onConfirmPlaintextEnrollment: mock(() => undefined),
    onCancelPlaintextEnrollment: mock(() => undefined),
    ...overrides,
  }
}

const wizardProps = (overrides?: Partial<DockerHostsCardViewProps>) => makeProps({ addDialog: ADD_OPEN, ...overrides })

// The Add Host wizard collects the host name on the first step and gates Next
// on it, so navigation tests must fill it before advancing.
async function enterHostName(user: TestUser, value = 'server1') {
  await user.type(screen.getByLabelText('Host name'), value)
}

beforeEach(() => {
  seedSession('admin')
})

describe('DockerHostsCardView', () => {
  describe('loading state', () => {
    it('shows loading indicator when isLoading is true', () => {
      render(<DockerHostsCardView {...makeProps({ isLoading: true })} />)
      expect(screen.getByText('Loading hosts…')).toBeDefined()
    })

    it('does not show host list when loading', () => {
      const host = makeHost()
      render(<DockerHostsCardView {...makeProps({ isLoading: true, agents: [host] })} />)
      expect(screen.queryByText('server1')).toBeNull()
    })
  })

  describe('section', () => {
    it('pins the heading, the add button and the empty message', () => {
      expect(DOCKER_HOSTS_HEADING).toBe('Docker hosts')
      expect(ADD_DOCKER_HOST_LABEL).toBe('Add Docker host')
      expect(NO_DOCKER_HOSTS_MESSAGE).toBe('No Docker hosts yet. Add one to watch its containers and deploy stacks to it.')
    })

    it('names the section after its heading and shows the empty message when there are no hosts', () => {
      render(<DockerHostsCardView {...makeProps()} />)
      const section = screen.getByRole('region', { name: DOCKER_HOSTS_HEADING })
      expect(within(section).getByRole('heading', { level: 2 }).textContent).toBe(DOCKER_HOSTS_HEADING)
      expect(within(section).getByText(NO_DOCKER_HOSTS_MESSAGE)).toBeDefined()
    })

    it('shows the hosts instead of the empty message once there are some', () => {
      const hosts = [makeHost({ id: 1, name: 'server1' }), makeHost({ id: 2, name: 'server2' })]
      render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
      expect(screen.getByTestId('agent-row-server1')).toBeDefined()
      expect(screen.getByTestId('agent-row-server2')).toBeDefined()
      expect(screen.queryByText(NO_DOCKER_HOSTS_MESSAGE)).toBeNull()
    })

    it('shows a load failure with a retry, and no list', async () => {
      const user = setupUser()
      const onRetry = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ isError: true, onRetry })} />)
      expect(screen.getByText('Failed to load hosts')).toBeDefined()
      expect(screen.getByText('The host list could not be fetched. Check the server logs and try again.')).toBeDefined()
      expect(screen.queryByText(NO_DOCKER_HOSTS_MESSAGE)).toBeNull()
      await user.click(screen.getByLabelText('Retry loading hosts'))
      expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('opens nothing by itself, and asks the parent to open the dialog from the add button', async () => {
      const user = setupUser()
      const onOpenAdd = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ onOpenAdd })} />)
      expect(screen.queryByRole('dialog')).toBeNull()
      await user.click(screen.getByRole('button', { name: ADD_DOCKER_HOST_LABEL }))
      expect(onOpenAdd).toHaveBeenCalledTimes(1)
    })

    it.each(['operator', 'viewer'] as const)('blocks the add button for the %s role', async (role) => {
      seedSession(role)
      const user = setupUser()
      const onOpenAdd = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ onOpenAdd })} />)
      const add = screen.getByRole('button', { name: ADD_DOCKER_HOST_LABEL })
      expect(add.getAttribute('aria-disabled')).toBe('true')
      await user.click(add)
      expect(onOpenAdd).not.toHaveBeenCalled()
    })
  })

  describe('rows', () => {
    const hosts = [makeHost({ id: 1, name: 'server1' }), makeHost({ id: 2, name: 'server2' })]

    it('updates the agent of the clicked row only', async () => {
      const user = setupUser()
      const onUpdateAgent = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onUpdateAgent })} />)
      await user.click(screen.getByLabelText('Update agent on server2'))
      expect(onUpdateAgent).toHaveBeenCalledTimes(1)
      expect(onUpdateAgent).toHaveBeenCalledWith(2)
    })

    it('turns Update agent off and shows the feedback on the rows they belong to', () => {
      render(
        <DockerHostsCardView
          {...makeProps({
            agents: hosts,
            updatingHostIds: new Set([1]),
            feedbackByHost: { 2: { severity: 'success', message: 'Update confirmed, agent now on v0.3.0' } },
          })}
        />,
      )
      expect(screen.getByLabelText('Update agent on server1').hasAttribute('disabled')).toBe(true)
      expect(screen.getByLabelText('Check server1').hasAttribute('disabled')).toBe(false)
      expect(screen.getByLabelText('Update agent on server2').hasAttribute('disabled')).toBe(false)
      expect(within(screen.getByTestId('agent-row-server2')).getByRole('status').textContent).toBe('Update confirmed, agent now on v0.3.0')
      expect(within(screen.getByTestId('agent-row-server1')).queryByRole('status')).toBeNull()
    })

    it('offers Finish setup on a never-verified host and hands that host to the parent', async () => {
      const user = setupUser()
      const onFinishSetup = mock(() => undefined)
      const half = makeHost({ id: 2, name: 'server2', agentUrl: '', pending: true, status: 'unknown', version: null })
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost(), half], onFinishSetup })} />)
      expect(within(screen.getByTestId('agent-row-server2')).getByText('Awaiting enrollment')).toBeDefined()
      expect(screen.queryByRole('button', { name: 'Finish setup of server1' })).toBeNull()
      await user.click(screen.getByRole('button', { name: 'Finish setup of server2' }))
      expect(onFinishSetup).toHaveBeenCalledTimes(1)
      expect(onFinishSetup).toHaveBeenCalledWith(half)
    })

    it('tells the user to add a ZFS node for an agent that still has ZFS turned on, and only on that row', () => {
      const agents = [makeHost({ capabilities: { docker: true, zfs: true } }), makeHost({ id: 2, name: 'server2' })]
      render(<DockerHostsCardView {...makeProps({ agents })} />)
      expect(screen.getByTestId('agent-zfs-moved-server1').textContent).toBe(AGENT_ZFS_MOVED_MESSAGE)
      expect(screen.queryByTestId('agent-zfs-moved-server2')).toBeNull()
    })

    it('stops telling the user to add a ZFS node once one has the agent host name or address', () => {
      const agents = [
        makeHost({ capabilities: { docker: true, zfs: true } }),
        makeHost({ id: 2, name: 'nas', agentUrl: 'https://10.0.0.7:9090', capabilities: { docker: true, zfs: true } }),
        makeHost({ id: 3, name: 'backup', agentUrl: 'https://10.0.0.8:9090', capabilities: { docker: true, zfs: true } }),
      ]
      render(<DockerHostsCardView {...makeProps({ agents, zfsNodes: [{ name: 'Server1', address: '192.168.9.9' }, { name: 'pve-nas', address: '10.0.0.7' }] })} />)
      expect(screen.queryByTestId('agent-zfs-moved-server1')).toBeNull()
      expect(screen.queryByTestId('agent-zfs-moved-nas')).toBeNull()
      expect(screen.getByTestId('agent-zfs-moved-backup')).toBeDefined()
    })

    it('says nothing about ZFS nodes until the node list has loaded', () => {
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost({ capabilities: { docker: true, zfs: true } })], zfsNodes: null })} />)
      expect(screen.queryByTestId('agent-zfs-moved-server1')).toBeNull()
    })

    it('counts the hosts with an agent update in a callout, and shows none when every agent is current', () => {
      const view = render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
      expect(screen.queryByTestId('agent-update-available-callout')).toBeNull()

      view.rerender(<DockerHostsCardView {...makeProps({ agents: [makeHost({ agentOutOfDate: true }), hosts[1]] })} />)
      const callout = within(screen.getByTestId('agent-update-available-callout'))
      expect(callout.getByText('Agent update available on 1 host')).toBeDefined()
      expect(callout.getByText(AGENT_UPDATE_AVAILABLE_MESSAGE)).toBeDefined()
      expect(within(screen.getByTestId('agent-row-server1')).getByLabelText('agent update available')).toBeDefined()
      expect(within(screen.getByTestId('agent-row-server2')).queryByLabelText('agent update available')).toBeNull()

      view.rerender(<DockerHostsCardView {...makeProps({ agents: hosts.map((host) => ({ ...host, agentOutOfDate: true })) })} />)
      expect(screen.getByText('Agent update available on 2 hosts')).toBeDefined()
    })
  })

  describe('health check', () => {
    it('calls onHealthCheck with host id when button clicked', async () => {
      const user = setupUser()
      const onHealthCheck = mock(() => undefined)
      render(
        <DockerHostsCardView
          {...makeProps({ agents: [makeHost()], onHealthCheck })}
        />
      )
      await user.click(screen.getByLabelText('Check server1'))
      expect(onHealthCheck).toHaveBeenCalledWith(1)
    })

    it('calls onHealthCheck with host id when the button is activated from the keyboard', async () => {
      const user = setupUser()
      const onHealthCheck = mock(() => undefined)
      render(
        <DockerHostsCardView
          {...makeProps({ agents: [makeHost()], onHealthCheck })}
        />
      )
      await activateWithKey(user, screen.getByLabelText('Check server1'), '{Enter}')
      expect(onHealthCheck).toHaveBeenCalledWith(1)
    })

    it('shows spinner when checkingHostIds contains host id', () => {
      render(
        <DockerHostsCardView
          {...makeProps({ agents: [makeHost()], checkingHostIds: new Set([1]) })}
        />
      )
      // The health check button should be disabled
      const btn = screen.getByLabelText('Check server1')
      expect(btn.hasAttribute('disabled')).toBe(true)
    })

    it('health check button is enabled when checkingHostIds does not contain host id', () => {
      render(
        <DockerHostsCardView
          {...makeProps({ agents: [makeHost({ id: 1 })], checkingHostIds: new Set([2]) })}
        />
      )
      const btn = screen.getByLabelText('Check server1')
      expect(btn.hasAttribute('disabled')).toBe(false)
    })
  })

  describe('remove host', () => {
    it('opens confirm dialog when remove button is clicked', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      expect(screen.getByRole('alertdialog', { name: 'Remove host' })).toBeDefined()
      expect(screen.getByRole('button', { name: 'Remove' })).toBeDefined()
    })

    it('shows host name in confirm dialog', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      const dialog = screen.getByRole('alertdialog')
      expect(dialog.textContent).toContain('server1')
    })

    it('calls onRemove with host id after confirm', async () => {
      const user = setupUser()
      const onRemove = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onRemove })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      const removeBtn = screen.getByRole('button', { name: 'Remove' })
      await user.click(removeBtn)
      expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }))
    })

    it('does not call onRemove when Cancel is clicked', async () => {
      const user = setupUser()
      const onRemove = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onRemove })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByText('Cancel'))
      expect(onRemove).not.toHaveBeenCalled()
    })

  })

  describe('add host wizard', () => {
    it('renders stepper with wizard steps', () => {
      render(<DockerHostsCardView {...wizardProps()} />)
      expect(screen.getByText('Host')).toBeDefined()
    })

    it('asks only for the host name on the first step', () => {
      render(<DockerHostsCardView {...wizardProps()} />)
      expect(screen.getByLabelText('Host name')).toBeDefined()
      expect(screen.queryByLabelText('Docker capability')).toBeNull()
    })

    it('Next button advances to compose step', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose')).toBeDefined()
    })

    it('stays on the Host step when Next is pressed before a host name is entered', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect((await screen.findByRole('alert')).textContent).toBe('Enter a name for this host.')
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('compose step shows compose file content', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByText('docker-compose.yml')).toBeDefined()
    })

    it('verify step shows the agent host and port fields', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      // Advance through host -> compose -> configuration -> verify
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByLabelText('Agent host or IP')).toBeDefined()
      expect(screen.getByLabelText('Agent port')).toBeDefined()
    })

    it('asks for the agent host when Verify connection is pressed with it empty', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      expect((await screen.findByRole('alert')).textContent).toBe('Enter the host name or IP address of the agent.')
    })

    it('Verify connection button is enabled when fields are filled', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), 'localhost')
      const btn = screen.getByRole('button', { name: 'Verify connection' })
      expect(btn.hasAttribute('disabled')).toBe(false)
    })

    it('composes the plain-HTTP URL from host and port when Verify connection is clicked', async () => {
      const user = setupUser()
      const onVerify = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...wizardProps({ onVerify })} />)
      await enterHostName(user, '  server1  ')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), '  10.1.1.99  ')
      await user.clear(screen.getByLabelText('Agent port'))
      await user.type(screen.getByLabelText('Agent port'), '9191')
      await user.click(screen.getByRole('button', { name: 'Verify connection' }))
      expect(onVerify).toHaveBeenCalledTimes(1)
      expect(onVerify).toHaveBeenCalledWith(1, 'http://10.1.1.99:9191')
    })

    it('Verify connection button is disabled while isProvisioning', async () => {
      const user = setupUser()
      const { rerender } = render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.type(screen.getByLabelText('Agent host or IP'), 'localhost')
      rerender(<DockerHostsCardView {...wizardProps({ isProvisioning: true })} />)
      const btn = screen.getByRole('button', { name: /Verifying/ })
      expect(btn.hasAttribute('disabled')).toBe(true)
    })

    it('shows the provisioning error with a re-run action on the verify step when provisionError is set', async () => {
      const user = setupUser()
      render(
        <DockerHostsCardView {...wizardProps({ provisionError: { message: 'Agent health check failed', retryUseless: false } })} />
      )
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByText('Agent health check failed')).toBeDefined()
      expect(screen.getByRole('button', { name: 'Re-run provisioning' })).toBeDefined()
    })

    it('does not show an error when provisionError is null', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps({ provisionError: null })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.queryByText('Agent health check failed')).toBeNull()
    })

    it('Back button goes to previous step', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose')).toBeDefined()
      await user.click(screen.getByRole('button', { name: 'Back' }))
      expect(screen.getByTestId('step-host-name')).toBeDefined()
    })

    it('references the key in the compose and puts the real key in the .env', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose').textContent).toContain('AGENT_TRUSTED_PUBKEY: ${AGENT_TRUSTED_PUBKEY}')
      expect(screen.getByTestId('step-compose').textContent).not.toContain('wizard-key-x')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-env').textContent).toContain('wizard-key-x')
    })

    it('does not show the verify-step pubkey display: the key lives in the compose', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
      expect(screen.queryByTestId('pubkey-display')).toBeNull()
    })
  })

  describe('edit host', () => {
    it('renders edit host button per row', () => {
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      expect(screen.getByLabelText('Edit server1')).toBeDefined()
    })

    it('opens edit dialog when edit button is clicked', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.getByRole('dialog')).toBeDefined()
      expect(screen.getByLabelText('Edit host name')).toBeDefined()
    })

    it('pre-fills edit dialog with current host values', async () => {
      const user = setupUser()
      const host = makeHost({ name: 'myserver', agentUrl: 'http://10.0.0.1:9090' })
      render(<DockerHostsCardView {...makeProps({ agents: [host] })} />)
      await user.click(screen.getByLabelText('Edit myserver'))
      expect((screen.getByLabelText('Edit host name') as HTMLInputElement).value).toBe('myserver')
      expect((screen.getByLabelText('Edit agent URL') as HTMLInputElement).value).toBe('http://10.0.0.1:9090')
    })

    it('edit dialog does not have Socket Proxy URL field', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.queryByLabelText('Edit Socket Proxy URL')).toBeNull()
    })

    it('calls onUpdate with the unchanged name and edited URL when Save is clicked', async () => {
      const user = setupUser()
      const onUpdate = mock(() => Promise.resolve(null))
      const host = makeHost()
      render(<DockerHostsCardView {...makeProps({ agents: [host], onUpdate })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      await user.clear(screen.getByLabelText('Edit agent URL'))
      await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      expect(onUpdate).toHaveBeenCalledWith(1, 'server1', 'http://10.0.0.9:9090')
    })

    it('does not call onUpdate when Cancel is clicked', async () => {
      const user = setupUser()
      const onUpdate = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(onUpdate).not.toHaveBeenCalled()
    })

    it('Save button is disabled while isUpdating', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], isUpdating: true })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(true)
    })
  })

})

describe('DockerHostsCardView host actions', () => {
  const hosts = [
    makeHost({ id: 1, name: 'server1' }),
    makeHost({ id: 2, name: 'server2', agentUrl: 'http://192.168.1.11:9090' }),
  ]
  const confirmDialog = () => screen.getByRole('alertdialog')
  const openModals = () => [...screen.queryAllByRole('dialog'), ...screen.queryAllByRole('alertdialog')]
  const dialogGone = () => waitFor(() => expect(openModals().length).toBe(0))

  describe('per-row buttons act on their own host', () => {
    it('checks the health of the second host', async () => {
      const user = setupUser()
      const onHealthCheck = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onHealthCheck })} />)
      await user.click(screen.getByLabelText('Check server2'))
      expect(onHealthCheck).toHaveBeenCalledTimes(1)
      expect(onHealthCheck).toHaveBeenCalledWith(2)
    })

    it('rotates TLS for the second host', async () => {
      const user = setupUser()
      const onRotateTls = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onRotateTls })} />)
      await user.click(screen.getByLabelText('Rotate TLS on server2'))
      expect(onRotateTls).toHaveBeenCalledTimes(1)
      expect(onRotateTls).toHaveBeenCalledWith(hosts[1])
    })

    it('opens the keypair dialog for the second host and asks to load its key', async () => {
      const user = setupUser()
      const onViewKeypair = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onViewKeypair, keypairJwkJson: '{"kty":"OKP","x":"abc"}', keypairFingerprint: 'AB:CD:EF' })} />)
      expect(screen.queryAllByRole('dialog').length).toBe(0)
      await user.click(screen.getByLabelText('Agent keypair of server2'))
      const dialog = screen.getByRole('dialog', { name: 'Agent keypair' })
      expect(within(dialog).getByText('server2')).toBeDefined()
      expect(onViewKeypair).toHaveBeenCalledTimes(1)
      expect(onViewKeypair).toHaveBeenCalledWith(2)
      expect(screen.getByTestId('host-pubkey-display').textContent).toBe('{"kty":"OKP","x":"abc"}')
      expect(screen.getByTestId('host-fingerprint-display').textContent).toBe('AB:CD:EF')
    })

    it('rotates the keypair of the host whose dialog is open after the confirming click', async () => {
      const user = setupUser()
      const onRotateKeypair = mock(() => undefined)
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onRotateKeypair, keypairJwkJson: '{"kty":"OKP","x":"abc"}' })} />)
      await user.click(screen.getByLabelText('Agent keypair of server2'))
      await user.click(screen.getByRole('button', { name: 'Rotate keypair' }))
      expect(onRotateKeypair).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: 'Confirm rotation' }))
      expect(onRotateKeypair).toHaveBeenCalledTimes(1)
      expect(onRotateKeypair).toHaveBeenCalledWith(2)
    })

    it('disables the keypair dialog actions while the keypair rotates', async () => {
      const user = setupUser()
      const view = render(<DockerHostsCardView {...makeProps({ agents: hosts, keypairJwkJson: '{"kty":"OKP","x":"abc"}' })} />)
      await user.click(screen.getByLabelText('Agent keypair of server1'))
      expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(false)
      view.rerender(<DockerHostsCardView {...makeProps({ agents: hosts, keypairJwkJson: '{"kty":"OKP","x":"abc"}', keypairRotating: true })} />)
      expect(screen.getByRole('button', { name: 'Close' }).hasAttribute('disabled')).toBe(true)
    })

    it('shows the loading state in the keypair dialog while the key loads', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: hosts, keypairLoading: true })} />)
      await user.click(screen.getByLabelText('Agent keypair of server1'))
      expect(screen.getByText('Loading keypair…')).toBeDefined()
    })

    it('closes the keypair dialog with Close', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
      await user.click(screen.getByLabelText('Agent keypair of server1'))
      await user.click(screen.getByRole('button', { name: 'Close' }))
      await dialogGone()
    })

    it('opens the edit dialog for the second host and saves against its id', async () => {
      const user = setupUser()
      const onUpdate = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onUpdate })} />)
      await user.click(screen.getByLabelText('Edit server2'))
      expect(screen.getByLabelText<HTMLInputElement>('Edit host name').value).toBe('server2')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await dialogGone()
      expect(onUpdate).toHaveBeenCalledTimes(1)
      expect(onUpdate).toHaveBeenCalledWith(2, 'server2', 'http://192.168.1.11:9090')
    })

    it('confirms removal of the second host by name and removes its id', async () => {
      const user = setupUser()
      const onRemove = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onRemove })} />)
      await user.click(screen.getByLabelText('Remove server2'))
      expect(within(confirmDialog()).getByText('server2')).toBeDefined()
      expect(within(confirmDialog()).queryAllByText('server1').length).toBe(0)
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      expect(onRemove).toHaveBeenCalledTimes(1)
      expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }))
    })
  })

  describe('row buttons while busy', () => {
    const labelsFor = (name: string) => [`Check ${name}`, `Edit ${name}`, `Agent keypair of ${name}`, `Rotate TLS on ${name}`, `Remove ${name}`]
    const labels = labelsFor('server1')

    it('enables every row button when nothing is in flight', () => {
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      for (const label of labels) expect(screen.getByLabelText(label).hasAttribute('disabled')).toBe(false)
    })

    it.each([
      ['a health check is running', { checkingHostIds: new Set([1]) }],
      ['a removal is running', { removingHostId: 1 }],
      ['a certificate enrollment is running', { enrollingHostIds: new Set([1]) }],
    ])('disables every button of the host while %s', (_label, overrides) => {
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], ...overrides })} />)
      for (const label of labels) expect(screen.getByLabelText(label).hasAttribute('disabled')).toBe(true)
    })

    it.each([
      ['running a health check', { checkingHostIds: new Set([2]) }],
      ['being removed', { removingHostId: 2 }],
      ['enrolling a certificate', { enrollingHostIds: new Set([2]) }],
    ])('leaves the other host\'s buttons enabled while the second host is %s', (_label, overrides) => {
      render(<DockerHostsCardView {...makeProps({ agents: hosts, ...overrides })} />)
      for (const label of labels) expect(screen.getByLabelText(label).hasAttribute('disabled')).toBe(false)
      for (const label of labelsFor('server2')) expect(screen.getByLabelText(label).hasAttribute('disabled')).toBe(true)
    })
  })

  describe('dialogs', () => {
    describe('plain HTTP enrollment question', () => {
      const asked = { id: 2, name: 'server2' }

      it('asks about the host it was raised for and hands that host back on confirm', async () => {
        const user = setupUser()
        const onConfirmPlaintextEnrollment = mock(() => undefined)
        const onCancelPlaintextEnrollment = mock(() => undefined)
        render(<DockerHostsCardView {...makeProps({ agents: hosts, plaintextConfirmHost: asked, onConfirmPlaintextEnrollment, onCancelPlaintextEnrollment })} />)
        expect(within(confirmDialog()).getByText(PLAINTEXT_ENROLL_TITLE)).toBeDefined()
        expect(within(confirmDialog()).getByText(plaintextEnrollMessage('server2'))).toBeDefined()
        await user.click(screen.getByRole('button', { name: PLAINTEXT_ENROLL_CONFIRM_LABEL }))
        expect(onConfirmPlaintextEnrollment).toHaveBeenCalledTimes(1)
        expect(onConfirmPlaintextEnrollment).toHaveBeenCalledWith(asked)
        expect(onCancelPlaintextEnrollment).not.toHaveBeenCalled()
      })

      it('cancels without confirming', async () => {
        const user = setupUser()
        const onConfirmPlaintextEnrollment = mock(() => undefined)
        const onCancelPlaintextEnrollment = mock(() => undefined)
        render(<DockerHostsCardView {...makeProps({ agents: hosts, plaintextConfirmHost: asked, onConfirmPlaintextEnrollment, onCancelPlaintextEnrollment })} />)
        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        expect(onCancelPlaintextEnrollment).toHaveBeenCalledTimes(1)
        expect(onConfirmPlaintextEnrollment).not.toHaveBeenCalled()
      })

      it('waits behind a dialog the user opened meanwhile, so two dialogs are never open at once', async () => {
        const user = setupUser()
        const view = render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
        await user.click(screen.getByLabelText('Remove server1'))
        view.rerender(<DockerHostsCardView {...makeProps({ agents: hosts, plaintextConfirmHost: asked })} />)
        expect(openModals()).toHaveLength(1)
        expect(within(confirmDialog()).queryByText(PLAINTEXT_ENROLL_TITLE)).toBeNull()

        await user.click(screen.getByRole('button', { name: 'Cancel' }))
        await waitFor(() => expect(within(confirmDialog()).getByText(PLAINTEXT_ENROLL_TITLE)).toBeDefined())
      })
    })

    it('closes the remove dialog after Remove is confirmed', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      await dialogGone()
    })

    it('closes the remove dialog with Cancel and with Escape', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await dialogGone()
      await user.click(screen.getByLabelText('Remove server1'))
      expect(confirmDialog()).toBeDefined()
      await user.keyboard('{Escape}')
      await dialogGone()
    })

    it('keeps the remove dialog open on a click outside', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(document.querySelectorAll('[data-slot="alert-dialog-backdrop"]')[0])
      expect(confirmDialog()).toBeDefined()
    })

    it('does not remove a host after the dialog was cancelled and reopened for another host', async () => {
      const user = setupUser()
      const onRemove = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onRemove })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await dialogGone()
      await user.click(screen.getByLabelText('Remove server2'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      expect(onRemove).toHaveBeenCalledTimes(1)
      expect(onRemove).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }))
    })

    it('keeps the remove dialog open until the removal settles', async () => {
      const user = setupUser()
      const { promise, resolve } = Promise.withResolvers<null>()
      const props = makeProps({ agents: [makeHost()], onRemove: () => promise })
      const view = render(<DockerHostsCardView {...props} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      view.rerender(<DockerHostsCardView {...props} removingHostId={1} />)
      const confirm = screen.getByRole('button', { name: 'Remove' })
      expect(confirm.querySelector('[data-slot="spinner"]')).not.toBeNull()
      expect(confirm.getAttribute('aria-disabled')).toBe('true')
      await user.keyboard('{Escape}')
      expect(confirmDialog()).toBeDefined()

      resolve(null)
      view.rerender(<DockerHostsCardView {...props} removingHostId={null} />)
      await dialogGone()
    })

    it('shows no old failure when the remove dialog opens for another host', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: hosts, onRemove: () => Promise.resolve('It failed.') })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      await user.click(screen.getByRole('button', { name: 'Remove' }))
      expect((await within(confirmDialog()).findByRole('alert')).textContent).toBe('It failed.')
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await dialogGone()
      await user.click(screen.getByLabelText('Remove server2'))
      expect(within(confirmDialog()).queryByRole('alert')).toBeNull()
    })

    it('disables the remove dialog buttons while a removal is running', async () => {
      const user = setupUser()
      const view = render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Remove server1'))
      expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(false)
      expect(screen.getByRole('button', { name: 'Remove' }).getAttribute('aria-disabled')).not.toBe('true')
      view.rerender(<DockerHostsCardView {...makeProps({ agents: [makeHost()], removingHostId: 1 })} />)
      expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: 'Remove' }).getAttribute('aria-disabled')).toBe('true')
    })

    it('closes the edit dialog with Cancel and with Escape', async () => {
      const user = setupUser()
      render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      await dialogGone()
      await user.click(screen.getByLabelText('Edit server1'))
      expect(screen.getByRole('dialog')).toBeDefined()
      await user.keyboard('{Escape}')
      await dialogGone()
    })

    it('keeps the edit dialog open while an update is running and disables its buttons', async () => {
      const user = setupUser()
      const view = render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
      await user.click(screen.getByLabelText('Edit server1'))
      view.rerender(<DockerHostsCardView {...makeProps({ agents: [makeHost()], isUpdating: true })} />)
      expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').disabled).toBe(true)
    })

    describe('after Save', () => {
      const UPDATE_FAILED: ServerFailureCopy = { message: 'Failed to update host', field: null }

      function pendingUpdate() {
        let settle: (refusal: ServerFailureCopy | null) => void = () => undefined
        const result = new Promise<ServerFailureCopy | null>((resolve) => { settle = resolve })
        const onUpdate = mock<DockerHostsCardViewProps['onUpdate']>(() => result)
        const finish = (refusal: ServerFailureCopy | null) => act(() => Promise.resolve(settle(refusal)))
        return { onUpdate, finish }
      }

      it('closes the edit dialog once the update succeeds, after a single onUpdate call', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        await finish(null)
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(1)
      })

      function PendingFlagCard({ onUpdate, hostList = [makeHost()] }: Readonly<{ onUpdate: DockerHostsCardViewProps['onUpdate']; hostList?: AgentInventoryEntry[] }>) {
        const [isUpdating, setIsUpdating] = useState(false)
        const trackedUpdate: DockerHostsCardViewProps['onUpdate'] = async (hostId, name, agentUrl) => {
          setIsUpdating(true)
          try {
            return await onUpdate(hostId, name, agentUrl)
          } finally {
            setIsUpdating(false)
          }
        }
        return <DockerHostsCardView {...makeProps({ agents: hostList, onUpdate: trackedUpdate, isUpdating })} />
      }

      it('ignores Escape and a backdrop click while the save is pending, then closes once it succeeds', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<PendingFlagCard onUpdate={onUpdate} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').disabled).toBe(true)

        await user.keyboard('{Escape}')
        const backdrops = document.querySelectorAll('[data-slot="dialog-backdrop"]')
        expect(backdrops).toHaveLength(1)
        await user.click(backdrops[0])
        expect(screen.getAllByRole('dialog')).toHaveLength(1)

        await finish(null)
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(1)
      })

      it('lets Escape close the dialog again once a failed save clears the pending flag', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<PendingFlagCard onUpdate={onUpdate} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await user.keyboard('{Escape}')
        expect(screen.getAllByRole('dialog')).toHaveLength(1)

        await finish(UPDATE_FAILED)
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').disabled).toBe(false)
        await user.keyboard('{Escape}')
        await dialogGone()

        onUpdate.mockImplementation(() => Promise.resolve(null))
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(2)
      })

      it('closes on success even while the pending flag is still set for that render', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        const view = render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        view.rerender(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate, isUpdating: true })} />)
        await user.keyboard('{Escape}')
        expect(screen.getAllByRole('dialog')).toHaveLength(1)

        await finish(null)

        await dialogGone()
      })

      it('calls onUpdate once when Save is double-clicked before the update settles', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.dblClick(screen.getByRole('button', { name: 'Save' }))
        await finish(null)
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(1)
      })

      it('keeps the edit dialog open with the edited URL when the update fails, and lets the user retry', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.clear(screen.getByLabelText('Edit agent URL'))
        await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await finish(UPDATE_FAILED)
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://10.0.0.9:9090')
        onUpdate.mockImplementation(() => Promise.resolve(null))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(2)
        expect(onUpdate).toHaveBeenLastCalledWith(1, 'server1', 'http://10.0.0.9:9090')
      })

      it('keeps the dialog open on Escape while the save runs, even before the card is told it is updating', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<DockerHostsCardView {...makeProps({ agents: hosts, onUpdate, isUpdating: false })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await user.keyboard('{Escape}')
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        await finish(UPDATE_FAILED)
        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        expect(screen.getByLabelText<HTMLInputElement>('Edit host name').value).toBe('server1')
        onUpdate.mockImplementation(() => Promise.resolve(null))
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(2)
      })

      it('offers no way out of the dialog mid-save, so no other host\'s dialog can be reached', async () => {
        const user = setupUser()
        const { onUpdate, finish } = pendingUpdate()
        render(<PendingFlagCard onUpdate={onUpdate} hostList={hosts} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.click(screen.getByRole('button', { name: 'Save' }))

        await user.keyboard('{Escape}')
        await user.click(document.querySelectorAll('[data-slot="dialog-backdrop"]')[0])
        const cancel = screen.getByRole('button', { name: 'Cancel' })
        expect(cancel.hasAttribute('disabled')).toBe(true)
        await user.click(cancel)

        expect(screen.getAllByRole('dialog')).toHaveLength(1)
        expect(screen.getByLabelText<HTMLInputElement>('Edit host name').value).toBe('server1')
        await finish(null)
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledTimes(1)
      })

      it('keeps the edits and still closes on success when the host list refreshes while the dialog is open', async () => {
        const user = setupUser()
        const onUpdate = mock(() => Promise.resolve(null))
        const view = render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.clear(screen.getByLabelText('Edit agent URL'))
        await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
        view.rerender(<DockerHostsCardView {...makeProps({ agents: [makeHost({ checkedAt: '2024-02-01T00:00:00.000Z' })], onUpdate })} />)
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://10.0.0.9:9090')
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await dialogGone()
        expect(onUpdate).toHaveBeenCalledWith(1, 'server1', 'http://10.0.0.9:9090')
      })

      it('shows the host\'s current values when the dialog is reopened after a successful save', async () => {
        const user = setupUser()
        const onUpdate = mock(() => Promise.resolve(null))
        render(<DockerHostsCardView {...makeProps({ agents: [makeHost()], onUpdate })} />)
        await user.click(screen.getByLabelText('Edit server1'))
        await user.clear(screen.getByLabelText('Edit agent URL'))
        await user.type(screen.getByLabelText('Edit agent URL'), 'http://10.0.0.9:9090')
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await dialogGone()
        await user.click(screen.getByLabelText('Edit server1'))
        expect(screen.getByLabelText<HTMLInputElement>('Edit agent URL').value).toBe('http://192.168.1.10:9090')
      })
    })
  })

  describe('add host wizard hand-offs', () => {
    it('creates the pending host with the entered name and capabilities when Next reaches the Compose step', async () => {
      const user = setupUser()
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...wizardProps({ onCreateHost })} />)
      await enterHostName(user, 'newbox')
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(onCreateHost).toHaveBeenCalledTimes(1)
      expect(onCreateHost).toHaveBeenCalledWith('newbox', { docker: true })
    })

    async function openVerifyStep(user: TestUser, props: DockerHostsCardViewProps) {
      const view = render(<DockerHostsCardView {...props} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-verify')).toBeDefined()
      return view
    }

    it('tells the user a running verification carries on, and closes on Close, Escape and a click outside', async () => {
      const user = setupUser()
      const onCloseAdd = mock(() => undefined)
      const view = await openVerifyStep(user, wizardProps({ onCloseAdd }))
      expect(screen.queryByText(VERIFY_KEEPS_RUNNING_MESSAGE)).toBeNull()

      view.rerender(<DockerHostsCardView {...wizardProps({ onCloseAdd, isProvisioning: true })} />)
      expect(screen.getByText(VERIFY_KEEPS_RUNNING_MESSAGE)).toBeDefined()
      expect(screen.getByRole('button', { name: 'Verifying…' }).hasAttribute('disabled')).toBe(true)
      expect(screen.getByLabelText('Agent host or IP').hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: 'Back' }).hasAttribute('disabled')).toBe(true)

      expect(screen.getAllByRole('button', { name: 'Close' }).length).toBe(1)
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onCloseAdd).toHaveBeenCalledTimes(1)
      await user.keyboard('{Escape}')
      expect(onCloseAdd).toHaveBeenCalledTimes(2)
      await user.click(document.querySelectorAll('[data-slot="dialog-backdrop"]')[0])
      expect(onCloseAdd).toHaveBeenCalledTimes(3)
    })

    it('keeps the dialog open on Escape while the host is being created', async () => {
      const user = setupUser()
      const onCloseAdd = mock(() => undefined)
      render(<DockerHostsCardView {...wizardProps({ onCloseAdd, isCreating: true })} />)
      await user.keyboard('{Escape}')
      expect(onCloseAdd).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).toBeDefined()
    })

    it('disables Back, Close and Next while the host is being created', async () => {
      const user = setupUser()
      const onCloseAdd = mock(() => undefined)
      const view = render(<DockerHostsCardView {...wizardProps({ onCloseAdd })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      for (const name of ['Back', 'Close', 'Next']) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false)
      view.rerender(<DockerHostsCardView {...wizardProps({ onCloseAdd, isCreating: true })} />)
      expect(screen.getByTestId('step-compose-loading')).toBeDefined()
      for (const name of ['Back', 'Close', 'Next']) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onCloseAdd).not.toHaveBeenCalled()
    })

    it('titles the dialog and asks the parent to close it from Close and from Escape', async () => {
      const user = setupUser()
      const onCloseAdd = mock(() => undefined)
      render(<DockerHostsCardView {...wizardProps({ onCloseAdd })} />)
      expect(within(screen.getByRole('dialog')).getByRole('heading').textContent).toBe(ADD_DOCKER_HOST_LABEL)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      await user.click(screen.getByRole('button', { name: 'Close' }))
      expect(onCloseAdd).toHaveBeenCalledTimes(1)
      await user.keyboard('{Escape}')
      expect(onCloseAdd).toHaveBeenCalledTimes(2)
    })

    it('opens a half-set-up host on the Compose file step with the same key, without creating it again', () => {
      const onCreateHost = mock(() => Promise.resolve(null))
      render(<DockerHostsCardView {...wizardProps({ addDialog: { key: 2, resume: { id: 1, name: 'server1' } }, onCreateHost })} />)
      expect(screen.getByTestId('step-compose').textContent).toContain('server1')
      expect(screen.queryByTestId('step-host-name')).toBeNull()
      expect(onCreateHost).not.toHaveBeenCalled()
    })

    it('starts from the first step again each time the dialog is opened', async () => {
      const user = setupUser()
      const view = render(<DockerHostsCardView {...wizardProps()} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(screen.getByTestId('step-compose')).toBeDefined()
      view.rerender(<DockerHostsCardView {...wizardProps({ addDialog: { key: 2, resume: null } })} />)
      expect(screen.getByTestId('step-host-name')).toBeDefined()
      expect(screen.getByLabelText<HTMLInputElement>('Host name').value).toBe('')
    })

    it('passes the creation flags through to the wizard', async () => {
      const user = setupUser()
      const view = render(<DockerHostsCardView {...wizardProps({ pendingHost: null })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      view.rerender(<DockerHostsCardView {...wizardProps({ pendingHost: null, isCreating: true })} />)
      expect(screen.getByTestId('step-compose-loading')).toBeDefined()
    })

    it('shows the keypair failure the create settles with on the Compose step', async () => {
      const user = setupUser()
      const onCreateHost = mock(() => Promise.resolve({ message: 'Failed to generate agent keypair: disk full', field: null }))
      render(<DockerHostsCardView {...wizardProps({ pendingHost: null, onCreateHost })} />)
      await enterHostName(user)
      await user.click(screen.getByRole('button', { name: 'Next' }))
      expect(await screen.findByText('Failed to generate agent keypair: disk full')).toBeDefined()
    })
  })
})

describe('bucketHostsByAgentChannel', () => {
  it('splits hosts by reported tag', () => {
    const onChannel = makeHost({ id: 1, name: 'a', agentImageTag: '0.1' })
    const offChannel = makeHost({ id: 2, name: 'b', agentImageTag: 'main' })
    const silent = makeHost({ id: 3, name: 'c', agentImage: null, agentImageTag: null })

    const buckets = bucketHostsByAgentChannel([onChannel, offChannel, silent], '0.1')

    expect(buckets.mismatched.map((h) => h.name)).toEqual(['b'])
    expect(buckets.unreported.map((h) => h.name)).toEqual(['c'])
  })

  it.each(['offline', 'unreachable', 'awaiting-enrollment', 'unknown'] as const)(
    'does not call a %s host unreported, since we never heard from it',
    (status) => {
      const host = makeHost({ id: 4, name: 'offline', agentImage: null, agentImageTag: null, status })
      const buckets = bucketHostsByAgentChannel([host], '0.1')
      expect(buckets.unreported).toEqual([])
      expect(buckets.mismatched).toEqual([])
    },
  )

  it('leaves a digest-pinned host out of both buckets', () => {
    const pinned = makeHost({
      id: 7,
      name: 'pinned',
      agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent@sha256:abc123',
      agentImageTag: null,
    })
    const buckets = bucketHostsByAgentChannel([pinned], '0.1')
    expect(buckets.unreported).toEqual([])
    expect(buckets.mismatched).toEqual([])
  })

  it.each([
    ['a malformed tag the agent could not parse', 'ghcr.io/x/agent:-bad'],
    ['an empty tag', 'ghcr.io/x/agent:'],
    ['a tag this app rejected as oversized', 'ghcr.io/x/agent:main'],
  ])('reports a host whose image is known but whose tag is not (%s)', (_label, image) => {
    const host = makeHost({ id: 8, name: 'untagged', agentImage: image, agentImageTag: null })
    const buckets = bucketHostsByAgentChannel([host], '0.1')
    expect(buckets.unreported.map((h) => h.name)).toEqual(['untagged'])
    expect(buckets.mismatched).toEqual([])
  })

  it('flags a main host against a 0.1 dashboard and the reverse', () => {
    const trunkHost = makeHost({ id: 5, name: 'devbox', agentImageTag: 'main' })
    expect(bucketHostsByAgentChannel([trunkHost], '0.1').mismatched).toHaveLength(1)
    expect(bucketHostsByAgentChannel([trunkHost], 'main').mismatched).toHaveLength(0)

    const releaseHost = makeHost({ id: 6, name: 'relbox', agentImageTag: '0.1' })
    expect(bucketHostsByAgentChannel([releaseHost], 'main').mismatched).toHaveLength(1)
  })
})

describe('agent channel notice', () => {
  const noticeProps = {
    expectedTag: '0.1',
    agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:0.1',
    mismatched: [],
    unreported: [],
  }

  it('stays hidden when every host matches the default channel', () => {
    render(<DockerHostsCardView {...makeProps({ agents: [makeHost()] })} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('surfaces hosts on the wrong channel from the card', () => {
    const hosts = [makeHost({ id: 9, name: 'oddball', agentImage: 'ghcr.io/x/agent:main', agentImageTag: 'main' })]
    render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
    const alert = within(screen.getByRole('alert'))
    expect(alert.getByText('1 host is not on the latest channel')).toBeTruthy()
    expect(alert.getByText('oddball')).toBeTruthy()
    expect(alert.getByText('ghcr.io/x/agent:main')).toBeTruthy()
  })

  it('names the channel and the images new hosts get', () => {
    render(<AgentChannelNotice {...noticeProps} />)
    expect(screen.getByText('Agents pinned to the 0.1 channel')).toBeTruthy()
    expect(screen.getByText('ghcr.io/jaredglaser/homelab-manager-agent:0.1').closest('p')!.textContent).toBe(
      'This dashboard is a 0.1 build, so hosts you add here are enrolled on ghcr.io/jaredglaser/homelab-manager-agent:0.1.',
    )
  })

  it('lists each mismatched host with the image it actually runs', () => {
    const mismatched = [
      makeHost({ id: 1, name: 'alpha', agentImage: 'ghcr.io/x/agent:latest', agentImageTag: 'latest' }),
      makeHost({ id: 2, name: 'beta', agentImage: 'ghcr.io/x/agent:v0.9', agentImageTag: 'v0.9' }),
    ]
    render(<AgentChannelNotice {...noticeProps} mismatched={mismatched} />)
    expect(screen.getByText('2 hosts are not on the 0.1 channel')).toBeTruthy()
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.getByText('ghcr.io/x/agent:latest')).toBeTruthy()
    expect(screen.getByText('beta')).toBeTruthy()
    expect(screen.getByText('ghcr.io/x/agent:v0.9')).toBeTruthy()
  })

  it('tells the operator how to move already-enrolled hosts', () => {
    const mismatched = [makeHost({ agentImage: 'ghcr.io/x/agent:latest', agentImageTag: 'latest' })]
    render(<AgentChannelNotice {...noticeProps} mismatched={mismatched} />)
    expect(screen.getByText('AGENT_IMAGE')).toBeTruthy()
    expect(screen.getByText('docker compose up -d')).toBeTruthy()
  })

  it('calls out hosts that reported no usable tag', () => {
    const unreported = [makeHost({ id: 3, name: 'silent', agentImage: null, agentImageTag: null })]
    render(<AgentChannelNotice {...noticeProps} expectedTag="latest" unreported={unreported} />)
    expect(screen.getByText('1 host has not reported a usable image tag')).toBeTruthy()
    expect(screen.getByText(/No usable image tag from silent/)).toBeTruthy()
  })

  it('keeps naming unreported hosts on an off-default channel', () => {
    const unreported = [
      makeHost({ id: 3, name: 'silent', agentImage: null, agentImageTag: null }),
      makeHost({ id: 4, name: 'quiet', agentImage: null, agentImageTag: null }),
    ]
    render(<AgentChannelNotice {...noticeProps} unreported={unreported} />)
    expect(screen.getByText('2 hosts have not reported a usable image tag')).toBeTruthy()
    expect(screen.getByText(/No usable image tag from silent, quiet/)).toBeTruthy()
  })

  it('raises the alert to a warning only when a host is off-channel', () => {
    const { unmount } = render(<AgentChannelNotice {...noticeProps} />)
    expect(screen.getByRole('alert').className).not.toContain('--warning')
    unmount()

    render(<AgentChannelNotice {...noticeProps} mismatched={[makeHost({ agentImageTag: 'latest' })]} />)
    expect(screen.getByRole('alert').className).toContain('--warning')
  })

  it('surfaces an unreported host from the card, not just the notice', () => {
    const hosts = [makeHost({ id: 9, name: 'silent', agentImage: null, agentImageTag: null })]
    render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
    const alert = within(screen.getByRole('alert'))
    expect(alert.getByText('1 host has not reported a usable image tag')).toBeTruthy()
    expect(alert.getByText(/No usable image tag from silent/)).toBeTruthy()
  })

  it('shows no notice for a digest-pinned host on the default channel', () => {
    const hosts = [makeHost({ agentImage: 'ghcr.io/x/agent@sha256:abc', agentImageTag: null })]
    render(<DockerHostsCardView {...makeProps({ agents: hosts })} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
