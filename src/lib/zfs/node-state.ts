export const ZFS_NODE_STATES = [
  'pending',
  'ok',
  'unreachable',
  'host_key_changed',
  'key_refused',
  'influxdb_missing',
  'timeout',
  'error',
  'key_unreadable',
  'no_ed25519_key',
  'openzfs_too_old',
] as const;
export type ZfsNodeState = (typeof ZFS_NODE_STATES)[number];

/** A ZFS node as every page sees it. Never carries the private key. */
export interface ZfsNodeSummary {
  id: number;
  name: string;
  address: string;
  port: number;
  allowedFrom: string | null;
  state: ZfsNodeState;
  /** SHA256 fingerprint the user confirmed, or null before the first confirm. */
  hostKeyFingerprint: string | null;
  /** The fingerprint the node presented when it did not match the pinned one, waiting for a confirm. */
  seenHostKeyFingerprint: string | null;
  /** Epoch ms of the last sample read, or null if none was. */
  lastSuccessAt: number | null;
}

export type ZfsNodeFailure = Exclude<ZfsNodeState, 'pending' | 'ok'>;

export function hostKeyConfirmPrompt(name: string): string {
  return `Confirm this is ${name}'s host key:`;
}

/** The command is marked with backticks for `CommandText`. */
export function hostKeyWhereToFind(name: string): string {
  return `It should match the last line the setup script printed on ${name}. To print it again, run \`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the node and compare the part that starts with SHA256.`;
}

/** `pools` is null when only the worker has read the node, since the node list does not name the pools. */
export function connectedMessage(name: string, pools: readonly string[] | null): string {
  if (pools === null) return `Connected to ${name}.`;
  if (pools.length === 0) return `Connected to ${name}. Found no pools.`;
  return `Connected to ${name}. Found ${pools.length} pool${pools.length === 1 ? '' : 's'}: ${pools.join(', ')}.`;
}

export function setupScriptIntro(name: string): string {
  return `Open a root shell on ${name}: SSH in as root, or open the node's Shell in the Proxmox web interface. Paste this and press Enter. It adds a user named hlm that can read your pools but cannot change them, and lets only this app's key run two read-only ZFS commands. When it finishes, it prints the node's host key fingerprint, which you check on the next step.`;
}

export const AGENT_ZFS_MOVED_MESSAGE =
  'ZFS is no longer read through the agent. Add this machine as a ZFS node to see its pools.';

export const ZFS_NODE_PENDING_MESSAGE = 'Waiting for the host key to be confirmed. Collection starts after that.';

/** True when the node's notice ends with "Showing the last data", so the ZFS page keeps its last sample on screen. */
export function showsLastData<T extends Pick<ZfsNodeSummary, 'state' | 'lastSuccessAt'>>(node: T): node is T & { lastSuccessAt: number } {
  return node.lastSuccessAt !== null && node.state !== 'ok' && node.state !== 'pending' && node.state !== 'no_ed25519_key';
}

/** Where a notice is shown. Only a Hosts row has the Check button, and the Add ZFS node dialog has Try again. */
export type ZfsNoticePlace = 'hosts-row' | 'zfs-page' | 'dialog';

const AFTER_SETUP_SCRIPT: Record<ZfsNoticePlace, string> = {
  'hosts-row': 'press Check',
  'zfs-page': 'press Check on the Hosts page',
  dialog: 'press Try again',
};

function stateMessage(node: Pick<ZfsNodeSummary, 'name' | 'port' | 'state'>, place: ZfsNoticePlace, hasBrokenPool: boolean): string | null {
  const { name, port } = node;
  switch (node.state) {
    case 'ok':
      return null;
    case 'pending':
      return ZFS_NODE_PENDING_MESSAGE;
    case 'unreachable':
      return `Can't reach ${name} over SSH on port ${port}.`;
    case 'host_key_changed':
      return `${name}'s host key changed, so collection stopped. If you reinstalled the node, confirm the new key on the Hosts page. If not, something may be impersonating it.`;
    case 'key_refused':
      return `${name} refused the app's key. Run the setup script on the node, then ${AFTER_SETUP_SCRIPT[place]}.`;
    case 'influxdb_missing':
      return `${name} is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node.`;
    case 'timeout':
      return `${name} stopped answering ZFS reads, so a pool may be suspended or a disk may be hanging. Check \`zpool status\` on the node.`;
    case 'error':
      if (hasBrokenPool) return `No new ZFS data from ${name}.`;
      return `Reading ZFS on ${name} failed. Run the setup script on the node again, then check the worker logs if it keeps failing.`;
    case 'no_ed25519_key':
      return `${name} has no ed25519 SSH host key, which the app needs. Run \`ssh-keygen -A\` on the node as root, then run the setup script again.`;
    case 'openzfs_too_old':
      return `${name} runs OpenZFS 2.2 or older. Reading it needs OpenZFS 2.3 or later (Proxmox VE 9).`;
    case 'key_unreadable':
      return `The app can't read its saved key for ${name}, so collection stopped. Check that the worker has the master key the key was saved with.`;
  }
}

/**
 * Commands in the notice are marked with backticks for `CommandText`.
 * With `hasBrokenPool`, a failed read no longer advises the setup script, which cannot repair a pool.
 */
export function zfsNodeNotice(
  node: Pick<ZfsNodeSummary, 'name' | 'port' | 'state' | 'lastSuccessAt'>,
  formatTime: (ms: number) => string,
  place: ZfsNoticePlace,
  hasBrokenPool = false,
): string | null {
  const message = stateMessage(node, place, hasBrokenPool);
  if (message === null || !showsLastData(node)) return message;
  return `${message} Showing the last data, from ${formatTime(node.lastSuccessAt)}.`;
}

export function formatNoticeTime(ms: number, use12HourTime: boolean): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: use12HourTime });
}

/** w8 shows for an agent left with the old ZFS flag until a ZFS node has the agent's name or its URL's host. */
export function agentNeedsZfsNode(
  agent: { name: string; agentUrl: string; capabilities: { docker?: boolean; zfs?: boolean } },
  nodes: readonly Pick<ZfsNodeSummary, 'name' | 'address'>[],
): boolean {
  if (!agent.capabilities.zfs) return false;
  let agentHost: string | null = null;
  try {
    agentHost = new URL(agent.agentUrl).hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  } catch {
    agentHost = null;
  }
  return !nodes.some((node) =>
    node.name.toLowerCase() === agent.name.toLowerCase()
    || (agentHost !== null && node.address.toLowerCase() === agentHost));
}
