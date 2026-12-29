import { Link } from '@tanstack/react-router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { pad2 } from '@/lib/utils/pad2'
import type { ProxmoxStateMessage } from '@/lib/channels/proxmox-state'
import type { ProxmoxCollectorStateView } from '@/types/proxmox'

export const PROXMOX_NOT_SET_UP = "Proxmox isn't set up. Add your cluster on the Hosts page, under Proxmox clusters."
/** Also the `/hosts` hash the not-set-up notice links to. */
export const PROXMOX_CLUSTERS_SECTION_ID = 'proxmox'
export const PROXMOX_TOKEN_REJECTED =
  'Proxmox rejected the API token. Check the token ID and secret, and that the token can read the cluster.'
export const PROXMOX_CERTIFICATE_REFUSED =
  "Proxmox's certificate isn't trusted. Allow self-signed certificates for this connection, or give Proxmox a trusted certificate."
export const PROXMOX_NUMBERS_UNREADABLE =
  'The server cannot read new Proxmox numbers right now, so what you see may be old. Check the server log.'

export function proxmoxKeyUnreadable(connection: Pick<ProxmoxCollectorStateView, 'host' | 'port'>): string {
  return `Homelab Manager can't read the saved token secret for ${connection.host}:${connection.port}, so collection stopped. Check that the worker has the master key the secret was saved with.`
}

export function formatClockTime(ms: number, use12Hour: boolean): string {
  const d = new Date(ms)
  if (!use12Hour) return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const h12 = ((d.getHours() + 11) % 12) + 1
  return `${h12}:${pad2(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`
}

/** The time is left out when no data is on screen, which happens when the outage is older than the page's preload window. */
export function unreachableMessage(
  connection: Pick<ProxmoxCollectorStateView, 'host' | 'port' | 'lastSuccessAt'>,
  use12Hour: boolean,
  dataOnScreen: boolean,
): string {
  const where = `Can't reach Proxmox at ${connection.host}:${connection.port}.`
  if (connection.lastSuccessAt === null || !dataOnScreen) return where
  return `${where} Showing the last data, from ${formatClockTime(connection.lastSuccessAt, use12Hour)}.`
}

export interface ProxmoxNotice {
  key: string
  text: string
  /** The first occurrence of `text` inside the notice links to the Hosts page section `hash`. */
  link?: { text: string; hash: string }
}

/**
 * Notices for the worker's recorded state. A `null` snapshot (not arrived yet) shows nothing, and a
 * `null` dataOnScreen (preload still running) holds back w3, whose wording depends on it.
 */
export function proxmoxStateNotices(
  snapshot: ProxmoxStateMessage | null,
  use12Hour: boolean,
  dataOnScreen: boolean | null,
): ProxmoxNotice[] {
  if (snapshot === null) return []
  if (snapshot.connections.length === 0) return [{ key: 'not-set-up', text: PROXMOX_NOT_SET_UP, link: { text: 'Hosts page', hash: PROXMOX_CLUSTERS_SECTION_ID } }]
  return snapshot.connections.flatMap((connection): ProxmoxNotice[] => {
    const key = connection.connectionId
    switch (connection.state) {
      case 'collecting':
        return []
      case 'unreachable':
        return dataOnScreen === null ? [] : [{ key, text: unreachableMessage(connection, use12Hour, dataOnScreen) }]
      case 'token_rejected':
        return [{ key, text: PROXMOX_TOKEN_REJECTED }]
      case 'certificate_refused':
        return [{ key, text: PROXMOX_CERTIFICATE_REFUSED }]
      case 'key_unreadable':
        return [{ key, text: proxmoxKeyUnreadable(connection) }]
    }
  })
}

/** True when the worker reports a connection that is collecting, or nothing has arrived yet: worth a loading spinner. */
export function proxmoxDataExpected(snapshot: ProxmoxStateMessage | null): boolean {
  return snapshot === null || snapshot.connections.some((c) => c.state === 'collecting')
}

export function ProxmoxNoticeList({ notices }: Readonly<{ notices: ProxmoxNotice[] }>) {
  if (notices.length === 0) return null
  return (
    <div className="flex flex-col gap-2 mb-3">
      {notices.map((notice) => (
        <Alert key={notice.key} variant="warning">
          <AlertDescription><NoticeText notice={notice} /></AlertDescription>
        </Alert>
      ))}
    </div>
  )
}

function NoticeText({ notice }: Readonly<{ notice: ProxmoxNotice }>) {
  const at = notice.link ? notice.text.indexOf(notice.link.text) : -1
  if (!notice.link || at < 0) return notice.text
  const end = at + notice.link.text.length
  return (
    <p>
      {notice.text.slice(0, at)}
      <Link to="/hosts" hash={notice.link.hash} className="underline">{notice.link.text}</Link>
      {notice.text.slice(end)}
    </p>
  )
}
