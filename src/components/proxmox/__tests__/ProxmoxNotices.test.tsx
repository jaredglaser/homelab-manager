import { describe, it, expect } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';

mockModule<typeof import('@tanstack/react-router')>('@tanstack/react-router', (real) => ({
  ...real,
  Link: ({ children, to, hash, ...rest }: { children: React.ReactNode; to: string; hash?: string; [key: string]: unknown }) => (
    <a href={hash ? `${to}#${hash}` : to} {...rest}>{children}</a>
  ),
}));

const {
  PROXMOX_CERTIFICATE_REFUSED,
  PROXMOX_CLUSTERS_SECTION_ID,
  PROXMOX_NOT_SET_UP,
  PROXMOX_NUMBERS_UNREADABLE,
  PROXMOX_TOKEN_REJECTED,
  ProxmoxNoticeList,
  formatClockTime,
  proxmoxDataExpected,
  proxmoxStateNotices,
  proxmoxKeyUnreadable,
  unreachableMessage,
} = await import('../ProxmoxNotices');
import type { ProxmoxCollectorStateView } from '@/types/proxmox';

const at1042 = new Date(2026, 10, 27, 10, 42).getTime();

function connection(overrides: Partial<ProxmoxCollectorStateView>): ProxmoxCollectorStateView {
  return {
    connectionId: 'pve.lan',
    host: 'pve.lan',
    port: 8006,
    state: 'collecting',
    lastSuccessAt: at1042,
    updatedAt: at1042,
    ...overrides,
  };
}

describe('Proxmox notice copy', () => {
  it('pins the accepted messages word for word', () => {
    expect(PROXMOX_NOT_SET_UP).toBe("Proxmox isn't set up. Add your cluster on the Hosts page, under Proxmox clusters.");
    expect(unreachableMessage(connection({}), false, true)).toBe(
      "Can't reach Proxmox at pve.lan:8006. Showing the last data, from 10:42.",
    );
    expect(PROXMOX_NUMBERS_UNREADABLE).toBe('The server cannot read new Proxmox numbers right now, so what you see may be old. Check the server log.');
    expect(PROXMOX_TOKEN_REJECTED).toBe(
      'Proxmox rejected the API token. Check the token ID and secret, and that the token can read the cluster.',
    );
    expect(PROXMOX_CERTIFICATE_REFUSED).toBe(
      "Proxmox's certificate isn't trusted. Allow self-signed certificates for this connection, or give Proxmox a trusted certificate.",
    );
  });

  it('names the address and port, and the master key to check, in the key_unreadable notice', () => {
    expect(proxmoxKeyUnreadable({ host: 'pve.lan', port: 8006 })).toBe(
      "Homelab Manager can't read the saved token secret for pve.lan:8006, so collection stopped. Check that the worker has the master key the secret was saved with.",
    );
  });

  it('fills in the address, port and time of w3, and leaves the time out when nothing ever arrived', () => {
    expect(unreachableMessage(connection({ host: '10.0.0.5', port: 8443 }), true, true)).toBe(
      "Can't reach Proxmox at 10.0.0.5:8443. Showing the last data, from 10:42 AM.",
    );
    expect(unreachableMessage(connection({ lastSuccessAt: null }), true, true)).toBe("Can't reach Proxmox at pve.lan:8006.");
  });

  it('formats the clock in 12 or 24 hours', () => {
    expect(formatClockTime(new Date(2026, 0, 1, 0, 5).getTime(), true)).toBe('12:05 AM');
    expect(formatClockTime(new Date(2026, 0, 1, 13, 7).getTime(), true)).toBe('1:07 PM');
    expect(formatClockTime(new Date(2026, 0, 1, 9, 7).getTime(), false)).toBe('09:07');
  });
});

describe('proxmoxStateNotices', () => {
  it('shows nothing before the worker state arrives', () => {
    expect(proxmoxStateNotices(null, true, false)).toEqual([]);
  });

  it('reads no connection at all as not set up', () => {
    expect(proxmoxStateNotices({ connections: [] }, true, false)).toEqual([
      { key: 'not-set-up', text: PROXMOX_NOT_SET_UP, link: { text: 'Hosts page', hash: PROXMOX_CLUSTERS_SECTION_ID } },
    ]);
  });

  it.each([
    ['collecting', []],
    ['unreachable', ["Can't reach Proxmox at pve.lan:8006. Showing the last data, from 10:42 AM."]],
    ['token_rejected', [PROXMOX_TOKEN_REJECTED]],
    ['certificate_refused', [PROXMOX_CERTIFICATE_REFUSED]],
    ['key_unreadable', [proxmoxKeyUnreadable(connection({}))]],
  ] as const)('maps %s to its message', (state, texts) => {
    expect(proxmoxStateNotices({ connections: [connection({ state })] }, true, true).map((n) => n.text)).toEqual([...texts]);
  });

  it('gives each connection its own notice, keyed by the connection', () => {
    const notices = proxmoxStateNotices({
      connections: [
        connection({ connectionId: 'a', host: 'a.lan', state: 'unreachable', lastSuccessAt: null }),
        connection({ connectionId: 'b', host: 'b.lan', state: 'token_rejected' }),
      ],
    }, true, true);
    expect(notices).toEqual([
      { key: 'a', text: "Can't reach Proxmox at a.lan:8006." },
      { key: 'b', text: PROXMOX_TOKEN_REJECTED },
    ]);
  });

  it('holds back w3 until it is known whether data is on screen, and keeps the other notices', () => {
    const notices = proxmoxStateNotices({
      connections: [connection({ connectionId: 'a', state: 'unreachable' }), connection({ connectionId: 'b', state: 'token_rejected' })],
    }, true, null);
    expect(notices.map((n) => n.text)).toEqual([PROXMOX_TOKEN_REJECTED]);
  });

  it('says only where Proxmox is when no data is on screen, even with a last success recorded', () => {
    const texts = proxmoxStateNotices({ connections: [connection({ state: 'unreachable' })] }, true, false).map((n) => n.text);
    expect(texts).toEqual(["Can't reach Proxmox at pve.lan:8006."]);
  });
});

describe('proxmoxDataExpected', () => {
  it('expects data while the state is unknown or a connection is collecting', () => {
    expect(proxmoxDataExpected(null)).toBe(true);
    expect(proxmoxDataExpected({ connections: [connection({})] })).toBe(true);
    expect(proxmoxDataExpected({ connections: [] })).toBe(false);
    expect(proxmoxDataExpected({ connections: [connection({ state: 'token_rejected' })] })).toBe(false);
    expect(proxmoxDataExpected({ connections: [connection({ state: 'key_unreadable' })] })).toBe(false);
  });
});

describe('ProxmoxNoticeList', () => {
  it('renders one alert per notice and nothing for none', () => {
    const { container, rerender } = render(<ProxmoxNoticeList notices={[]} />);
    expect(container.innerHTML).toBe('');
    rerender(<ProxmoxNoticeList notices={[{ key: 'x', text: PROXMOX_NOT_SET_UP }]} />);
    expect(screen.getByRole('alert').textContent).toBe(PROXMOX_NOT_SET_UP);
  });

  it('renders a notice link inside the unchanged text', () => {
    render(<ProxmoxNoticeList notices={proxmoxStateNotices({ connections: [] }, true, false)} />);
    expect(screen.getByRole('alert').textContent).toBe(PROXMOX_NOT_SET_UP);
    expect(screen.getByRole('link', { name: 'Hosts page' }).getAttribute('href')).toBe(`/hosts#${PROXMOX_CLUSTERS_SECTION_ID}`);
  });

  it('keeps the linked notice one paragraph, so the grid description does not split it into rows', () => {
    render(<ProxmoxNoticeList notices={proxmoxStateNotices({ connections: [] }, true, false)} />);
    const description = screen.getByRole('alert').querySelector('[data-slot="alert-description"]')!;
    const link = screen.getByRole('link', { name: 'Hosts page' });

    expect(description.childNodes).toHaveLength(1);
    expect(link.parentElement?.parentElement === description).toBe(true);
    expect(link.parentElement?.textContent).toBe(PROXMOX_NOT_SET_UP);
  });
});
