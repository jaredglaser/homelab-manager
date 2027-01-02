import { describe, expect, test } from 'bun:test';
import {
  AGENT_ZFS_MOVED_MESSAGE,
  ZFS_NODE_PENDING_MESSAGE,
  agentNeedsZfsNode,
  connectedMessage,
  formatNoticeTime,
  hostKeyConfirmPrompt,
  hostKeyWhereToFind,
  setupScriptIntro,
  showsLastData,
  zfsNodeNotice,
  ZFS_NODE_STATES,
  type ZfsNodeState,
  type ZfsNoticePlace,
} from '../node-state';

const at1042 = new Date(2026, 10, 27, 10, 42).getTime();
const time = (ms: number) => formatNoticeTime(ms, false);

function notice(state: ZfsNodeState, lastSuccessAt: number | null = at1042, place: ZfsNoticePlace = 'hosts-row') {
  return zfsNodeNotice({ name: 'pve1', port: 22, state, lastSuccessAt }, time, place);
}

describe('ZFS node copy', () => {
  test('w1 setup step', () => {
    expect(setupScriptIntro('pve1')).toBe(
      "Open a root shell on pve1: SSH in as root, or open the node's Shell in the Proxmox web interface. Paste this and press Enter. It adds a user named hlm that can read your pools but cannot change them, and lets only this app's key run two read-only ZFS commands. When it finishes, it prints the node's host key fingerprint, which you check on the next step.",
    );
  });

  test('w3 host key confirm, with the fingerprint shown on its own between the two', () => {
    expect(hostKeyConfirmPrompt('pve1')).toBe("Confirm this is pve1's host key:");
    expect(hostKeyWhereToFind('pve1')).toBe(
      'It should match the last line the setup script printed on pve1. To print it again, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the node and compare the part that starts with SHA256.',
    );
  });

  test('w3 connected', () => {
    expect(connectedMessage('pve1', ['rpool', 'tank'])).toBe('Connected to pve1. Found 2 pools: rpool, tank.');
    expect(connectedMessage('pve1', ['tank'])).toBe('Connected to pve1. Found 1 pool: tank.');
    expect(connectedMessage('pve1', [])).toBe('Connected to pve1. Found no pools.');
    expect(connectedMessage('pve1', null)).toBe('Connected to pve1.');
  });

  test('w4 unreachable, with and without earlier data', () => {
    expect(notice('unreachable')).toBe("Can't reach pve1 over SSH on port 22. Showing the last data, from 10:42.");
    expect(notice('unreachable', null)).toBe("Can't reach pve1 over SSH on port 22.");
  });

  test('w5 host key changed, with and without earlier data', () => {
    expect(notice('host_key_changed')).toBe(
      "pve1's host key changed, so collection stopped. If you reinstalled the node, confirm the new key on the Hosts page. If not, something may be impersonating it. Showing the last data, from 10:42.",
    );
    expect(notice('host_key_changed', null)).toBe(
      "pve1's host key changed, so collection stopped. If you reinstalled the node, confirm the new key on the Hosts page. If not, something may be impersonating it.",
    );
  });

  test('key refused, naming the button of the place it is shown, with and without earlier data', () => {
    expect(notice('key_refused', null)).toBe("pve1 refused the app's key. Run the setup script on the node, then press Check.");
    expect(notice('key_refused')).toBe("pve1 refused the app's key. Run the setup script on the node, then press Check. Showing the last data, from 10:42.");
    expect(notice('key_refused', null, 'zfs-page')).toBe("pve1 refused the app's key. Run the setup script on the node, then press Check on the Hosts page.");
    expect(notice('key_refused', null, 'dialog')).toBe("pve1 refused the app's key. Run the setup script on the node, then press Try again.");
  });

  test('w7 zpool_influxdb missing, with and without earlier data', () => {
    expect(notice('influxdb_missing')).toBe(
      'pve1 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node. Showing the last data, from 10:42.',
    );
    expect(notice('influxdb_missing', null)).toBe(
      'pve1 is missing zpool_influxdb, which comes with ZFS. Update the zfsutils-linux package on the node.',
    );
  });

  test('w8 agent still flagged with ZFS', () => {
    expect(AGENT_ZFS_MOVED_MESSAGE).toBe('ZFS is no longer read through the agent. Add this machine as a ZFS node to see its pools.');
  });

  test('notices for a hung read, a failed read and a node waiting for a confirm', () => {
    expect(notice('timeout')).toBe(
      'pve1 stopped answering ZFS reads, so a pool may be suspended or a disk may be hanging. Check `zpool status` on the node. Showing the last data, from 10:42.',
    );
    expect(notice('error')).toBe(
      'Reading ZFS on pve1 failed. Run the setup script on the node again, then check the worker logs if it keeps failing. Showing the last data, from 10:42.',
    );
    expect(zfsNodeNotice({ name: 'pve1', port: 22, state: 'error', lastSuccessAt: at1042 }, time, 'zfs-page', true)).toBe(
      'No new ZFS data from pve1. Showing the last data, from 10:42.',
    );
    expect(notice('pending')).toBe(ZFS_NODE_PENDING_MESSAGE);
    expect(ZFS_NODE_PENDING_MESSAGE).toBe('Waiting for the host key to be confirmed. Collection starts after that.');
    expect(notice('ok')).toBeNull();
    expect(notice('key_unreadable')).toBe(
      "The app can't read its saved key for pve1, so collection stopped. Check that the worker has the master key the key was saved with. Showing the last data, from 10:42.",
    );
    expect(notice('key_unreadable', null)).toBe(
      "The app can't read its saved key for pve1, so collection stopped. Check that the worker has the master key the key was saved with.",
    );
    expect(notice('timeout', null)).toBe(
      'pve1 stopped answering ZFS reads, so a pool may be suspended or a disk may be hanging. Check `zpool status` on the node.',
    );
    expect(notice('error', null)).toBe(
      'Reading ZFS on pve1 failed. Run the setup script on the node again, then check the worker logs if it keeps failing.',
    );
    expect(notice('pending', null)).toBe(ZFS_NODE_PENDING_MESSAGE);
    expect(notice('openzfs_too_old', null)).toBe('pve1 runs OpenZFS 2.2 or older. Reading it needs OpenZFS 2.3 or later (Proxmox VE 9).');
    expect(notice('no_ed25519_key', null)).toBe(notice('no_ed25519_key'));
    expect(notice('no_ed25519_key')).toBe(
      'pve1 has no ed25519 SSH host key, which the app needs. Run `ssh-keygen -A` on the node as root, then run the setup script again.',
    );
  });

  test('w8 clears once a ZFS node has the agent host name or the host of its URL', () => {
    const agent = { name: 'nas', agentUrl: 'https://[fd00::7]:9090', capabilities: { docker: true, zfs: true } };
    expect(agentNeedsZfsNode(agent, [])).toBe(true);
    expect(agentNeedsZfsNode(agent, [{ name: 'NAS', address: 'x' }])).toBe(false);
    expect(agentNeedsZfsNode(agent, [{ name: 'pve', address: 'FD00::7' }])).toBe(false);
    expect(agentNeedsZfsNode(agent, [{ name: 'pve', address: 'fd00::8' }])).toBe(true);
    expect(agentNeedsZfsNode({ ...agent, capabilities: { docker: true } }, [])).toBe(false);
    expect(agentNeedsZfsNode({ ...agent, agentUrl: '' }, [{ name: 'other', address: '' }])).toBe(true);
  });
});

describe('showsLastData', () => {
  test.each(ZFS_NODE_STATES)('is true for %s exactly when its notice ends with the last-data line', (state) => {
    for (const lastSuccessAt of [at1042, null]) {
      expect(showsLastData({ state, lastSuccessAt })).toBe(notice(state, lastSuccessAt)?.endsWith(`Showing the last data, from ${time(at1042)}.`) ?? false);
    }
  });
});
