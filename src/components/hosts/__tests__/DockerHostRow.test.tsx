import { describe, it, expect, mock, beforeEach } from 'bun:test'
import { fireEvent, render, screen } from '@testing-library/react'
import DockerHostRow, {
  AGENT_STORED_VERSION_MESSAGE,
  AGENT_UPDATE_AVAILABLE_MESSAGE,
  agentTagTooltip,
  shownStatus,
  type DockerHostRowProps,
} from '@/components/hosts/DockerHostRow'
import { OPERATOR_DENIED_COPY, VIEWER_DENIED_COPY } from '@/hooks/useAuth'
import { AGENT_INVENTORY_STATUSES, buildStoredAgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { AgentInventoryEntry, AgentInventoryFailure } from '@/lib/hosts/agent-inventory'
import type { ManagedHost } from '@/lib/database/repositories/host-repository'
import { AGENT_ZFS_MOVED_MESSAGE } from '@/lib/zfs/node-state'
import { findOpenTooltip, roleReasonOf, seedSession } from '@/lib/test/session'
import { setupUser } from '@/lib/test/user-event'

const makeAgent = (overrides?: Partial<AgentInventoryEntry>): AgentInventoryEntry => ({
  id: 1,
  name: 'homeserver',
  agentUrl: 'https://192.168.1.10:9090',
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

const makeStoredHost = (overrides?: Partial<ManagedHost>): ManagedHost => ({
  id: 1,
  name: 'homeserver',
  agentUrl: 'https://192.168.1.10:9090',
  capabilities: { docker: true },
  agentVersion: '0.2.0',
  agentImage: null,
  agentImageTag: null,
  agentImageDigest: null,
  agentOutOfDate: false,
  failure: null,
  status: 'healthy',
  createdAt: new Date('2026-09-25T00:00:00Z'),
  updatedAt: new Date('2026-09-25T00:00:00Z'),
  lastSweptAt: new Date('2026-09-25T23:00:00Z'),
  agentUpdate: null,
  tlsEnrollment: null,
  ...overrides,
})

function makeProps(overrides?: Partial<DockerHostRowProps>): DockerHostRowProps {
  return {
    agent: makeAgent(),
    expectedImageTag: 'latest',
    isUpdating: false,
    isChecking: false,
    isRemoving: false,
    isEnrolling: false,
    feedback: undefined,
    failuresInDialog: false,
    needsZfsNode: false,
    onUpdate: mock(() => undefined),
    onHealthCheck: mock(() => undefined),
    onEdit: mock(() => undefined),
    onRemove: mock(() => undefined),
    onKeypair: mock(() => undefined),
    onRotateTls: mock(() => undefined),
    onFinishSetup: mock(() => undefined),
    ...overrides,
  }
}

const ACTION_NAMES = [
  'Update agent on homeserver',
  'Check homeserver',
  'Edit homeserver',
  'Agent keypair of homeserver',
  'Rotate TLS on homeserver',
  'Remove homeserver',
]

beforeEach(() => {
  seedSession('admin')
})

describe('agentTagTooltip', () => {
  it('shows just the image when the host is on channel', () => {
    expect(agentTagTooltip(makeAgent(), 'latest')).toBe('ghcr.io/jaredglaser/homelab-manager-agent:latest')
  })

  it('explains the mismatch when the host is off channel', () => {
    const host = makeAgent({ agentImage: 'ghcr.io/x/agent:main', agentImageTag: 'main' })
    expect(agentTagTooltip(host, '0.1')).toBe(
      "ghcr.io/x/agent:main does not match this dashboard's 0.1 channel",
    )
  })

  it('names the dashboard channel it compared against', () => {
    const host = makeAgent({ agentImage: 'ghcr.io/x/agent:0.1', agentImageTag: '0.1' })
    expect(agentTagTooltip(host, 'main')).toContain("dashboard's main channel")
  })

  it('falls back to the tag when only the tag is known', () => {
    const host = makeAgent({ agentImage: null, agentImageTag: 'main' })
    expect(agentTagTooltip(host, 'main')).toBe('main')
  })
})

describe('shownStatus', () => {
  it('reads a never-verified host with no probe result as awaiting enrollment', () => {
    expect(shownStatus({ pending: true, status: 'unknown' })).toBe('awaiting-enrollment')
  })

  it.each(AGENT_INVENTORY_STATUSES)('keeps %s for a verified host', (status) => {
    expect(shownStatus({ pending: false, status })).toBe(status)
  })

  it.each(AGENT_INVENTORY_STATUSES.filter((status) => status !== 'unknown'))(
    'keeps what the probe found (%s) for a host that is still pending',
    (status) => {
      expect(shownStatus({ pending: true, status })).toBe(status)
    },
  )
})

describe('DockerHostRow', () => {
  it('renders the name, status, version, image tag and URL', () => {
    render(<DockerHostRow {...makeProps()} />)
    const row = screen.getByTestId('agent-row-homeserver')
    expect(row.textContent).toContain('homeserver')
    expect(screen.getByText('Online')).toBeDefined()
    expect(screen.getByText('Agent v0.2.0')).toBeDefined()
    expect(screen.getByLabelText('agent image tag').textContent).toBe('latest')
    expect(screen.getByText('https://192.168.1.10:9090')).toBeDefined()
  })

  it.each([
    ['online', 'Online'],
    ['offline', 'Offline'],
    ['unreachable', 'Unreachable'],
    ['awaiting-enrollment', 'Awaiting enrollment'],
    ['unknown', 'Unknown'],
  ] as const)('labels the %s status %s', (status, label) => {
    render(<DockerHostRow {...makeProps({ agent: makeAgent({ status }) })} />)
    expect(screen.getByText(label)).toBeDefined()
  })

  it('shows a host that was created and never verified as Awaiting enrollment', () => {
    const entry = buildStoredAgentInventoryEntry(makeStoredHost({ agentUrl: '', agentVersion: null, status: 'pending', lastSweptAt: null }))
    expect(entry).toMatchObject({ pending: true, status: 'unknown' })
    render(<DockerHostRow {...makeProps({ agent: entry })} />)
    expect(screen.getByText('Awaiting enrollment')).toBeDefined()
    expect(screen.queryByText('Unknown')).toBeNull()
  })

  it('renders no tag chip when the agent reported none', () => {
    render(<DockerHostRow {...makeProps({ agent: makeAgent({ agentImage: null, agentImageTag: null }) })} />)
    expect(screen.queryByLabelText('agent image tag')).toBeNull()
  })

  it('marks an off-channel tag chip as a warning, and leaves an on-channel one plain', () => {
    const view = render(<DockerHostRow {...makeProps({ agent: makeAgent({ agentImageTag: 'main' }) })} />)
    expect(screen.getByLabelText('agent image tag').className).toContain('bg-warning')
    view.rerender(<DockerHostRow {...makeProps()} />)
    expect(screen.getByLabelText('agent image tag').className).not.toContain('bg-warning')
  })

  const FAILURE_COPY: Array<{ code: AgentInventoryFailure['code']; status: AgentInventoryEntry['status']; copy: string; showsDetail: boolean }> = [
    {
      code: 'offline',
      status: 'offline',
      copy: 'The host did not answer the health check. Check that the agent container is running and reachable at the URL stored for this host, then check again.',
      showsDetail: true,
    },
    {
      code: 'unreachable',
      status: 'unreachable',
      copy: 'Something answered at the host URL, but it is not a healthy agent. Check that the URL stored for this host points at the agent, then check again.',
      showsDetail: true,
    },
    {
      code: 'awaiting-enrollment',
      status: 'awaiting-enrollment',
      copy: 'The agent is serving plain HTTP because it holds no certificate yet. Enroll a certificate for this host, then check again.',
      showsDetail: false,
    },
    {
      code: 'agent-unhealthy',
      status: 'unreachable',
      copy: 'The agent answered but reports that it is unhealthy, because it cannot reach Docker. Check that the Docker socket or daemon on the agent host is running and mounted into the agent container, then check again.',
      showsDetail: false,
    },
    {
      code: 'certificate-rejected',
      status: 'unreachable',
      copy: "The manager rejected the agent's TLS certificate: it does not match the pinned one, has expired, or does not cover the host name in the URL. If the URL uses an address the certificate does not cover, change it to a host name the certificate does cover. Otherwise follow the agent TLS recovery steps in the self-hosting guide to enroll a fresh certificate, then check again.",
      showsDetail: true,
    },
    {
      code: 'clock-wrong',
      status: 'unreachable',
      copy: "This host's clock is raw probe detail 4521 the app's clock, so its agent refuses the app. Set the clock that is wrong, then check again.",
      showsDetail: false,
    },
    {
      code: 'health_check_failed',
      status: 'offline',
      copy: 'The host health check did not pass. Check the agent logs, then check again.',
      showsDetail: true,
    },
  ]

  for (const { code, status, copy, showsDetail } of FAILURE_COPY) {
    it(`renders the ${code} copy, ${showsDetail ? 'with' : 'without'} the probe detail`, () => {
      render(<DockerHostRow {...makeProps({ agent: makeAgent({ status, failure: { code, message: 'raw probe detail 4521' } }) })} />)
      expect(screen.getByText(copy)).toBeDefined()
      expect(screen.queryByText('raw probe detail 4521') !== null).toBe(showsDetail)
    })
  }

  it('does not render a failure line for an online agent', () => {
    render(<DockerHostRow {...makeProps({ agent: makeAgent({ failure: { code: 'offline', message: 'stale' } }) })} />)
    expect(screen.queryByText(/then check again/)).toBeNull()
  })

  it.each(AGENT_INVENTORY_STATUSES)('marks the version as stored only when the agent is not online (%s)', (status) => {
    render(<DockerHostRow {...makeProps({ agent: makeAgent({ status }) })} />)
    const badge = screen.queryByLabelText('stored version')
    expect(badge === null).toBe(status === 'online')
    if (badge) expect(badge.textContent).toBe('stored')
  })

  it('shows an online agent built from its stored row with its version and no stored badge', () => {
    const entry = buildStoredAgentInventoryEntry(makeStoredHost())
    expect(entry.status).toBe('online')
    render(<DockerHostRow {...makeProps({ agent: entry })} />)
    expect(screen.getByText('Agent v0.2.0')).toBeDefined()
    expect(screen.queryByLabelText('stored version')).toBeNull()
  })

  it.each([
    ['enrolling', makeStoredHost({ agentVersion: null, failure: { code: 'awaiting-enrollment', detail: null } }), 'awaiting-enrollment'],
    ['broken', makeStoredHost({ agentVersion: null, status: 'error', failure: { code: 'unreachable', detail: null } }), 'unreachable'],
  ] as const)('shows no version, and no stored badge, for a %s host that never reported one', (_label, stored, status) => {
    const entry = buildStoredAgentInventoryEntry(stored)
    expect(entry.status).toBe(status)
    render(<DockerHostRow {...makeProps({ agent: entry })} />)
    expect(screen.getByText('Agent version unknown')).toBeDefined()
    expect(screen.queryByLabelText('stored version')).toBeNull()
  })

  it('pins the stored-version tooltip copy and shows it when the badge is focused', async () => {
    expect(AGENT_STORED_VERSION_MESSAGE).toBe(
      'Last version the agent reported. It is not online right now, so this may be out of date.',
    )
    render(<DockerHostRow {...makeProps({ agent: makeAgent({ status: 'offline' }) })} />)
    fireEvent.focus(screen.getByLabelText('stored version'))
    expect((await screen.findByText(AGENT_STORED_VERSION_MESSAGE)).textContent).toBe(AGENT_STORED_VERSION_MESSAGE)
  })

  it('pins the update-available copy and shows the badge only for an out-of-date agent', async () => {
    expect(AGENT_UPDATE_AVAILABLE_MESSAGE).toBe(
      'A newer agent image is available for this host. Select Update agent to apply it.',
    )
    const view = render(<DockerHostRow {...makeProps()} />)
    expect(screen.queryByLabelText('agent update available')).toBeNull()
    view.rerender(<DockerHostRow {...makeProps({ agent: makeAgent({ agentOutOfDate: true }) })} />)
    fireEvent.focus(screen.getByLabelText('agent update available'))
    expect((await screen.findByText(AGENT_UPDATE_AVAILABLE_MESSAGE)).textContent).toBe(AGENT_UPDATE_AVAILABLE_MESSAGE)
  })

  it('tells the user to add a ZFS node only when the row is told to', () => {
    const view = render(<DockerHostRow {...makeProps()} />)
    expect(screen.queryByTestId('agent-zfs-moved-homeserver')).toBeNull()
    view.rerender(<DockerHostRow {...makeProps({ needsZfsNode: true })} />)
    expect(screen.getByTestId('agent-zfs-moved-homeserver').textContent).toBe(AGENT_ZFS_MOVED_MESSAGE)
  })

  it.each([
    ['success', 'text-success'],
    ['error', 'text-destructive'],
    ['warning', 'text-warning'],
    ['info', 'text-muted-foreground'],
  ] as const)('colours a %s line under the row with %s', (severity, colour) => {
    render(<DockerHostRow {...makeProps({ feedback: { severity, message: 'A line about this host.' } })} />)
    expect(screen.getByRole('status').className.split(' ')).toContain(colour)
  })

  it.each([
    ['info', true],
    ['success', true],
    ['warning', true],
    ['error', false],
  ] as const)('with a line of severity %s, shows the health text: %p', (severity, shown) => {
    render(<DockerHostRow {...makeProps({
      agent: makeAgent({ status: 'offline', failure: { code: 'offline', message: 'probe detail 4711' } }),
      feedback: { severity, message: 'the line' },
    })} />)
    expect(screen.queryAllByText(/^The host did not answer the health check\./)).toHaveLength(shown ? 1 : 0)
    expect(screen.queryAllByText('probe detail 4711')).toHaveLength(shown ? 1 : 0)
    expect(screen.getByRole('status').textContent).toBe('the line')
  })

  it('shows the update feedback under the row', () => {
    render(<DockerHostRow {...makeProps({ feedback: { severity: 'success', message: 'Update confirmed, agent now on v0.3.0' } })} />)
    expect(screen.getByRole('status').textContent).toBe('Update confirmed, agent now on v0.3.0')
  })

  describe('actions', () => {
    it('labels Update agent and Check with words, and names every action after the host', () => {
      render(<DockerHostRow {...makeProps()} />)
      expect(screen.getByRole('button', { name: 'Update agent on homeserver' }).textContent).toBe('Update agent')
      expect(screen.getByRole('button', { name: 'Check homeserver' }).textContent).toBe('Check')
      for (const name of ACTION_NAMES) expect(screen.getByRole('button', { name })).toBeDefined()
    })

    it.each([
      ['Update agent on homeserver', 'onUpdate'],
      ['Check homeserver', 'onHealthCheck'],
      ['Edit homeserver', 'onEdit'],
      ['Agent keypair of homeserver', 'onKeypair'],
      ['Rotate TLS on homeserver', 'onRotateTls'],
      ['Remove homeserver', 'onRemove'],
    ] as const)('%s calls %s and nothing else', async (name, handler) => {
      const user = setupUser()
      const props = makeProps()
      render(<DockerHostRow {...props} />)
      await user.click(screen.getByRole('button', { name }))
      for (const key of ['onUpdate', 'onHealthCheck', 'onEdit', 'onKeypair', 'onRotateTls', 'onRemove', 'onFinishSetup'] as const) {
        expect(props[key]).toHaveBeenCalledTimes(key === handler ? 1 : 0)
      }
    })

    it('enables every action when nothing is in flight', () => {
      render(<DockerHostRow {...makeProps()} />)
      for (const name of ACTION_NAMES) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false)
    })

    it.each([
      ['a health check', { isChecking: true }],
      ['a removal', { isRemoving: true }],
      ['a certificate enrollment', { isEnrolling: true }],
    ])('disables every action while %s is running', (_label, overrides) => {
      render(<DockerHostRow {...makeProps(overrides)} />)
      for (const name of ACTION_NAMES) expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(true)
    })

    it('disables Update agent and Rotate TLS, and nothing else, while an agent update runs', () => {
      render(<DockerHostRow {...makeProps({ isUpdating: true })} />)
      for (const name of ACTION_NAMES) {
        expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(
          name === 'Update agent on homeserver' || name === 'Rotate TLS on homeserver',
        )
      }
    })

    it.each([
      ['an agent update', { isUpdating: true }],
      ['a certificate enrollment', { isEnrolling: true }],
    ])('disables Finish setup on a half-set-up host while %s runs', (_label, overrides) => {
      render(<DockerHostRow {...makeProps({ agent: makeAgent({ pending: true, status: 'unknown' }), ...overrides })} />)
      expect(screen.getByRole('button', { name: 'Finish setup of homeserver' }).hasAttribute('disabled')).toBe(true)
    })

    it('shows a spinner in place of the Rotate TLS icon while a certificate is enrolled', () => {
      const view = render(<DockerHostRow {...makeProps()} />)
      const rotate = () => screen.getByRole('button', { name: 'Rotate TLS on homeserver' })
      expect(rotate().querySelector('[data-slot="spinner"]')).toBeNull()
      view.rerender(<DockerHostRow {...makeProps({ isEnrolling: true })} />)
      expect(rotate().querySelector('[data-slot="spinner"]')).not.toBeNull()
    })

    it('offers Finish setup only on a host that was never verified, and hides Rotate TLS there', async () => {
      const user = setupUser()
      const view = render(<DockerHostRow {...makeProps()} />)
      expect(screen.queryByRole('button', { name: 'Finish setup of homeserver' })).toBeNull()

      const props = makeProps({ agent: makeAgent({ pending: true, status: 'unknown', agentUrl: '', version: null }) })
      view.rerender(<DockerHostRow {...props} />)
      const finish = screen.getByRole('button', { name: 'Finish setup of homeserver' })
      expect(finish.textContent).toBe('Finish setup')
      expect(screen.queryByRole('button', { name: 'Rotate TLS on homeserver' })).toBeNull()
      await user.click(finish)
      expect(props.onFinishSetup).toHaveBeenCalledTimes(1)
    })

    it('lets an operator check a host and blocks every other action with the role reason', async () => {
      seedSession('operator')
      const user = setupUser()
      const props = makeProps({ agent: makeAgent({ pending: true }) })
      render(<DockerHostRow {...props} />)
      for (const name of [...ACTION_NAMES.filter((n) => n !== 'Check homeserver' && !n.startsWith('Rotate TLS')), 'Finish setup of homeserver']) {
        const control = screen.getByRole('button', { name })
        expect(control.getAttribute('aria-disabled')).toBe('true')
        expect(roleReasonOf(control)).toBe(OPERATOR_DENIED_COPY)
        fireEvent.click(control)
      }
      for (const key of ['onUpdate', 'onEdit', 'onKeypair', 'onRemove', 'onFinishSetup'] as const) expect(props[key]).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'Check homeserver' }))
      expect(props.onHealthCheck).toHaveBeenCalledTimes(1)
    })

    it('blocks every action for a viewer with the role reason, and a click calls nothing', async () => {
      seedSession('viewer')
      const user = setupUser()
      const props = makeProps()
      render(<DockerHostRow {...props} />)
      for (const name of ACTION_NAMES) {
        const control = screen.getByRole('button', { name })
        expect(control.getAttribute('aria-disabled')).toBe('true')
        expect(roleReasonOf(control)).toBe(VIEWER_DENIED_COPY)
        fireEvent.click(control)
      }
      for (const key of ['onUpdate', 'onHealthCheck', 'onEdit', 'onKeypair', 'onRotateTls', 'onRemove'] as const) expect(props[key]).not.toHaveBeenCalled()
      await user.hover(screen.getByRole('button', { name: 'Check homeserver' }))
      expect(await findOpenTooltip()).toBe(VIEWER_DENIED_COPY)
    })
  })
})
