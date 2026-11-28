import { describe, it, expect } from 'bun:test'
import {
  PROXMOX_ADMIN_ONLY,
  PROXMOX_CERTIFICATE_REFUSED_TEST,
  PROXMOX_COLLECTING,
  PROXMOX_CONNECTION_GONE,
  PROXMOX_FIELD_LABELS,
  PROXMOX_INVALID_ADDRESS,
  PROXMOX_INVALID_PORT,
  PROXMOX_INVALID_TOKEN,
  PROXMOX_INVALID_TOKEN_ID,
  PROXMOX_IPV6_NEEDS_BRACKETS,
  PROXMOX_LIMIT_REACHED,
  PROXMOX_SECRET_REQUIRED,
  PROXMOX_NO_CONNECTIONS,
  PROXMOX_SAVED_TOAST,
  PROXMOX_SAVE_FAILED,
  PROXMOX_SECRET_KEPT_HINT,
  PROXMOX_TEST_FAILED,
  PROXMOX_TOKEN_REJECTED_TEST,
  proxmoxAddressError,
  proxmoxAddressTaken,
  proxmoxRemoveFailed,
  proxmoxRemoveQuestion,
  proxmoxSaveFailure,
  proxmoxTestMessage,
  proxmoxTokenIdError,
  proxmoxUnreachable,
} from '../proxmox-connection-copy'

describe('Proxmox connection copy', () => {
  it('pins the accepted messages w1 to w9 word for word', () => {
    expect(Object.values(PROXMOX_FIELD_LABELS).join(' · ')).toBe(
      'Address · Port · Token ID (user@realm!token) · Token secret · Allow self-signed certificate',
    )
    expect(PROXMOX_SECRET_KEPT_HINT).toBe('Stored encrypted. Leave blank to keep the current secret.')
    expect(proxmoxTestMessage({ ok: true, clusterName: 'homelab', release: '9.0', nodeCount: 2 }, 'pve.lan', 8006))
      .toBe('Connected to homelab (Proxmox VE 9.0), 2 nodes.')
    expect(proxmoxTestMessage({ ok: false, code: 'unreachable' }, 'pve.lan', 8006)).toBe(
      "Couldn't reach pve.lan on port 8006. Check the address and that the port is open from the server running Homelab Manager.",
    )
    expect(proxmoxTestMessage({ ok: false, code: 'token_rejected' }, 'pve.lan', 8006)).toBe('Proxmox rejected the token. Check the token ID and secret.')
    expect(proxmoxTestMessage({ ok: false, code: 'certificate_refused' }, 'pve.lan', 8006)).toBe(
      "Proxmox's certificate isn't trusted. Turn on \"Allow self-signed certificate\" or give Proxmox a trusted certificate.",
    )
    expect(PROXMOX_SAVED_TOAST).toBe('Proxmox cluster saved. Stats start within a few seconds.')
    expect(proxmoxRemoveQuestion('homelab')).toBe('Remove homelab? Its history stays, but no new stats are collected.')
    expect(PROXMOX_ADMIN_ONLY).toBe('Only admins can change Proxmox connections.')
    expect(PROXMOX_TOKEN_REJECTED_TEST).toBe(proxmoxTestMessage({ ok: false, code: 'token_rejected' }, 'x', 1))
    expect(PROXMOX_CERTIFICATE_REFUSED_TEST).toBe(proxmoxTestMessage({ ok: false, code: 'certificate_refused' }, 'x', 1))
    expect(proxmoxUnreachable('pve.lan', 8006)).toBe(proxmoxTestMessage({ ok: false, code: 'unreachable' }, 'pve.lan', 8006))
  })

  it('pins the copy that is not on the plan page', () => {
    expect(proxmoxTestMessage({ ok: true, clusterName: 'pve1', release: '8.2', nodeCount: 1 }, 'pve1.lan', 8006))
      .toBe('Connected to pve1 (Proxmox VE 8.2), 1 node.')
    expect(proxmoxTestMessage({ ok: false, code: 'not_found' }, 'pve.lan', 8006)).toBe(PROXMOX_CONNECTION_GONE)
    expect(PROXMOX_CONNECTION_GONE).toBe('This Proxmox connection was removed, maybe from another tab. Close this form and add it again.')
    expect(proxmoxSaveFailure({ ok: false, code: 'address_taken' }, 'pve.lan')).toBe('A Proxmox connection to pve.lan already exists.')
    expect(proxmoxAddressTaken('pve.lan')).toBe('A Proxmox connection to pve.lan already exists.')
    expect(proxmoxSaveFailure({ ok: false, code: 'not_found' }, 'pve.lan')).toBe(PROXMOX_CONNECTION_GONE)
    expect(PROXMOX_NO_CONNECTIONS).toBe('No Proxmox cluster added yet.')
    expect(PROXMOX_COLLECTING).toBe('Collecting')
    expect(PROXMOX_INVALID_ADDRESS).toBe('Enter a host name or IP address, without https:// or a port.')
    expect(PROXMOX_INVALID_PORT).toBe('Enter a port from 1 to 65535.')
    expect(PROXMOX_INVALID_TOKEN).toBe('Use only letters, digits and symbols, with no spaces.')
    expect(PROXMOX_SAVE_FAILED).toBe("Couldn't save the Proxmox connection. Try again.")
    expect(PROXMOX_TEST_FAILED).toBe("Couldn't run the test. Try again.")
    expect(proxmoxRemoveFailed('homelab')).toBe("Couldn't remove homelab. Try again.")
  })

  it('pins the copy added for one cluster, the secret rule, the token ID format and IPv6', () => {
    expect(PROXMOX_LIMIT_REACHED).toBe(
      'A Proxmox cluster is already set up, maybe from another tab. Close this form and edit that one instead.',
    )
    expect(proxmoxSaveFailure({ ok: false, code: 'limit_reached' }, 'pve.lan')).toBe(PROXMOX_LIMIT_REACHED)
    expect(PROXMOX_SECRET_REQUIRED).toBe('Enter the token secret again, because the address, port or token ID changed.')
    expect(proxmoxSaveFailure({ ok: false, code: 'secret_required' }, 'pve.lan')).toBe(PROXMOX_SECRET_REQUIRED)
    expect(proxmoxTestMessage({ ok: false, code: 'secret_required' }, 'pve.lan', 8006)).toBe(PROXMOX_SECRET_REQUIRED)
    expect(PROXMOX_INVALID_TOKEN_ID).toBe('Enter the token ID as user@realm!token, for example root@pam!homelab-manager.')
    expect(PROXMOX_IPV6_NEEDS_BRACKETS).toBe('Put an IPv6 address in square brackets, for example [fd00::10].')
  })

  it.each([
    ['', null],
    ['pve.lan', null],
    ['[fd00::10]', null],
    ['fd00::10', 'Put an IPv6 address in square brackets, for example [fd00::10].'],
    ['::ffff:10.0.0.5', 'Put an IPv6 address in square brackets, for example [fd00::10].'],
    ['pve.lan:8006', 'Enter a host name or IP address, without https:// or a port.'],
    ['https://pve.lan', 'Enter a host name or IP address, without https:// or a port.'],
  ])('words the address %p as %p', (address, error) => {
    expect(proxmoxAddressError(address)).toBe(error)
  })

  it.each([
    ['', null],
    ['root@pam!homelab-manager', null],
    ['svc.mon@pve!t_1', null],
    ['root@pam', PROXMOX_INVALID_TOKEN_ID],
    ['root!homelab', PROXMOX_INVALID_TOKEN_ID],
    ['root@pam!', PROXMOX_INVALID_TOKEN_ID],
    ['root@pam!1token', PROXMOX_INVALID_TOKEN_ID],
    ['ro ot@pam!t', PROXMOX_INVALID_TOKEN_ID],
    ['jane@corp.com@authentik!hlm', null],
    ['ops!team@ldap!hlm', null],
    ['root@pve-2.lab_x!a.b-c_d', null],
    ['root@p!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['root@pam!h', PROXMOX_INVALID_TOKEN_ID],
    ['root@1pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['a:b@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['a/b@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['root@pam!hlm!x', PROXMOX_INVALID_TOKEN_ID],
    ['root@pa+m!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['jäne@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
  ])('checks the token ID %p against Proxmox\'s token ID grammar', (tokenId, error) => {
    expect(proxmoxTokenIdError(tokenId)).toBe(error)
  })
})
