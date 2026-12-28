export const ZFS_NODE_USER = 'hlm';
export const ZFS_NODE_HOME = '/var/lib/hlm';
export const ZFS_DISPATCH_PATH = '/usr/local/libexec/homelab-manager/zfs-read';

/** The only two commands the dispatcher runs, matched as whole strings. */
export const ZFS_INFLUXDB_COMMAND = 'zpool_influxdb --no-histograms';
export const ZFS_STATUS_COMMAND = 'zpool status -j --json-int';

export const DISPATCH_EXIT_MISSING = 127;
export const DISPATCH_EXIT_REFUSED = 126;
/** Its timeout ending the command, a 125 or 137 from any cause, or the command's own 124: the collector reads each as a hung read. */
export const DISPATCH_EXIT_TIMEOUT = 124;
/** Not 127, which the app reads as zpool_influxdb missing. */
export const DISPATCH_EXIT_NO_TIMEOUT = 69;

export interface DispatcherLimits {
  /** The collector sets no timeout of its own, so this is what ends its hung reads. The probe gives up first, at 10 s. */
  timeoutSeconds: number;
  /** A command that ignores SIGTERM gets SIGKILL this long after it. */
  killAfterSeconds: number;
}

export const DEFAULT_DISPATCHER_LIMITS: DispatcherLimits = { timeoutSeconds: 15, killAfterSeconds: 5 };

/** The only variable the ZFS commands get, so none the client sends (LANG, LC_*) reaches them. */
export const DISPATCH_ENV_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';

export interface DispatcherPaths {
  /** Proxmox links it into /bin. Upstream packages install it under /usr/lib/zfs-linux. */
  influxdb: readonly string[];
  zpool: readonly string[];
  timeout: readonly string[];
}

export const DEFAULT_DISPATCHER_PATHS: DispatcherPaths = {
  influxdb: ['/bin/zpool_influxdb', '/usr/lib/zfs-linux/zpool_influxdb'],
  zpool: ['/usr/sbin/zpool', '/sbin/zpool'],
  timeout: ['/usr/bin/timeout', '/bin/timeout'],
};

/** First comment of the dispatcher and the sshd settings, which the removal commands look for. */
const INSTALLED_MARK = 'Installed by homelab-manager.';

const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

function pathList(paths: readonly string[]): string {
  for (const path of paths) {
    if (!SAFE_PATH.test(path)) throw new Error(`Unsafe dispatcher path: ${path}`);
  }
  return paths.join(' ');
}

/** It never echoes the command back, so a crafted command cannot write escapes to the caller's terminal. */
export function buildDispatcherScript(paths: DispatcherPaths = DEFAULT_DISPATCHER_PATHS, limits: DispatcherLimits = DEFAULT_DISPATCHER_LIMITS): string {
  return `#!/bin/sh
# ${INSTALLED_MARK} Runs two read-only ZFS commands for the ${ZFS_NODE_USER} user
# and refuses the rest.
run_read() {
  for limit in ${pathList(paths.timeout)}; do
    if [ -x "$limit" ]; then
      "$limit" -k ${limits.killAfterSeconds} ${limits.timeoutSeconds} /usr/bin/env -i PATH=${DISPATCH_ENV_PATH} "$@"
      status=$?
      # GNU timeout dies by its own SIGKILL (137), uutils 0.10 exits 137, and uutils 0.0.24
      # and 0.2.2 exit 125 when -k is given and the command obeyed SIGTERM.
      case $status in 125|137) exit ${DISPATCH_EXIT_TIMEOUT} ;; esac
      exit $status
    fi
  done
  echo 'timeout is not installed on this node.' >&2
  exit ${DISPATCH_EXIT_NO_TIMEOUT}
}
case "\${SSH_ORIGINAL_COMMAND-}" in
  '${ZFS_INFLUXDB_COMMAND}')
    for bin in ${pathList(paths.influxdb)}; do
      if [ -x "$bin" ]; then run_read "$bin" --no-histograms; fi
    done
    echo 'zpool_influxdb is not installed on this node.' >&2
    exit ${DISPATCH_EXIT_MISSING}
    ;;
  '${ZFS_STATUS_COMMAND}')
    for bin in ${pathList(paths.zpool)}; do
      if [ -x "$bin" ]; then run_read "$bin" status -j --json-int; fi
    done
    echo 'zpool is not installed on this node.' >&2
    exit ${DISPATCH_EXIT_MISSING}
    ;;
  *)
    echo 'This key may only run the homelab-manager ZFS reads.' >&2
    exit ${DISPATCH_EXIT_REFUSED}
    ;;
esac
`;
}

/** An address list for the `from=` key option: hosts, IPs, CIDRs and wildcards, comma separated, no quotes. */
const ALLOWED_FROM = /^[A-Za-z0-9.:/*?!,_-]{1,255}$/;
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/;
const NODE_NAME = /^[A-Za-z0-9_-]{1,100}$/;

export function isValidAllowedFrom(value: string): boolean {
  return ALLOWED_FROM.test(value);
}

export interface SetupScriptInput {
  nodeName: string;
  /** `ssh-ed25519 <base64>` without a comment. */
  publicKey: string;
  /** The worker's address, written as `from=` when given. */
  allowedFrom: string | null;
  paths?: DispatcherPaths;
}

export function buildAuthorizedKeysLine({ nodeName, publicKey, allowedFrom }: SetupScriptInput): string {
  if (!NODE_NAME.test(nodeName)) throw new Error('Unsafe node name for authorized_keys');
  if (!PUBLIC_KEY.test(publicKey)) throw new Error('Unexpected public key format');
  if (allowedFrom !== null && !isValidAllowedFrom(allowedFrom)) throw new Error('Unsafe from= value');
  const options = ['restrict', `command="${ZFS_DISPATCH_PATH}"`];
  if (allowedFrom !== null) options.push(`from="${allowedFrom}"`);
  return `${options.join(',')} ${publicKey} homelab-manager:${nodeName}`;
}

export const ZFS_SSHD_DROP_IN = '/etc/ssh/sshd_config.d/homelab-manager-hlm.conf';
const HOST_KEY = '/etc/ssh/ssh_host_ed25519_key.pub';

export function buildSshdDropIn(): string {
  return `# ${INSTALLED_MARK} Applies to the ${ZFS_NODE_USER} user only.
Match User ${ZFS_NODE_USER}
    AuthorizedKeysFile ${ZFS_NODE_HOME}/.ssh/authorized_keys
    ForceCommand ${ZFS_DISPATCH_PATH}
    AllowTcpForwarding no
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    PermitTunnel no
    PasswordAuthentication no
    KbdInteractiveAuthentication no
Match all
`;
}

/** Every line of the pasted text fits this, so a narrow terminal or dialog never cuts a command in two. */
export const SETUP_SCRIPT_MAX_LINE = 100;

const NOT_ROOT_MESSAGE =
  'Run this as root. Switch to root with su -, or sudo -i where root has no password (as on Ubuntu), then paste it again.';

/** A root shell from a plain su keeps the user's PATH, which has no sbin. */
const SBIN_ON_PATH = 'PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"\nexport PATH';

const RELOAD_SSHD = `if command -v systemctl >/dev/null && systemctl is-active --quiet ssh 2>/dev/null; then
  systemctl reload ssh
elif command -v systemctl >/dev/null && systemctl is-active --quiet sshd 2>/dev/null; then
  systemctl reload sshd
else`;

/** One single-quoted sh word written as pieces sh joins back (`'a'\` then `'b'`), so no line passes the limit. */
function quotedInPieces(prefix: string, text: string, suffix = ''): string {
  if (text.includes("'")) throw new Error('Text for a single-quoted word cannot hold a quote');
  const lines: string[] = [];
  let lead = prefix;
  let rest = text;
  while (lead.length + rest.length + 2 + suffix.length > SETUP_SCRIPT_MAX_LINE) {
    const room = SETUP_SCRIPT_MAX_LINE - lead.length - 3;
    let cut = room;
    while (cut > 0 && rest[cut] !== ' ' && rest[cut - 1] !== ',') cut--;
    if (cut === 0) cut = room;
    lines.push(`${lead}'${rest.slice(0, cut)}'\\`);
    rest = rest.slice(cut);
    lead = '';
  }
  lines.push(`${lead}'${rest}'${suffix}`);
  return lines.join('\n');
}

/**
 * `install -d -o root` would chown through a link and `rm` would delete inside it, so a link or a path another user owns stops the script.
 * A parent another user can write to lets them rename a checked directory and put their own in its place after the check.
 */
export function buildPathGuard(paths: readonly string[]): string {
  const list = pathList(paths).split(' ').map((path) => `  ${path}`).join(' \\\n');
  return `for path in \\
${list}; do
  if [ -L "$path" ] || { [ -e "$path" ] && [ "$(stat -c %u "$path")" != 0 ]; }; then
    fail "$path is a link or is not owned by root. Remove it, then run this script again."
  fi
  if [ -e "$path" ]; then
    case "$(stat -c %A "$path")" in
      ?????w*|????????w*)
        fail "$path can be changed by users other than root.\\
 To remove write access for everyone but root, run:
    chmod go-w $path
Then run this script again." ;;
    esac
  fi
done
`;
}

function buildSetupBody(input: SetupScriptInput): string {
  const keyLine = buildAuthorizedKeysLine(input);
  const dispatcher = buildDispatcherScript(input.paths);
  const dispatchDir = ZFS_DISPATCH_PATH.slice(0, ZFS_DISPATCH_PATH.lastIndexOf('/'));
  const influxdbPaths = pathList((input.paths ?? DEFAULT_DISPATCHER_PATHS).influxdb);
  const user = ZFS_NODE_USER;
  return `# homelab-manager: read-only ZFS access for this node. Run as root.
set -eu
# A root shell from a plain su keeps the user's PATH, which has no sbin,
# so sshd, useradd and usermod would not be found.
${SBIN_ON_PATH}
# Every file starts private to root and gets its final mode after it is written,
# so no other user can open it in between.
umask 077
fail() {
  echo "$1" >&2
  exit 1
}
[ "$(id -u)" -eq 0 ] ||
${quotedInPieces('  fail ', NOT_ROOT_MESSAGE)}
[ -f ${HOST_KEY} ] ||
  fail 'This node has no ed25519 SSH host key, which the app needs. Run:
    ssh-keygen -A
Then run this script again.'
if getent passwd ${user} >/dev/null; then
  [ "$(getent passwd ${user} | cut -d: -f7)" = ${ZFS_DISPATCH_PATH} ] ||
${quotedInPieces('    fail ', `A user named ${user} already exists and was not created by this script. Remove or rename it, then run this script again.`)}
fi
${buildPathGuard(['/usr/local', '/usr/local/libexec', dispatchDir, ZFS_NODE_HOME, `${ZFS_NODE_HOME}/.ssh`])}
command -v sshd >/dev/null ||
${quotedInPieces('  fail ', 'sshd is not installed on this node. Install the openssh-server package, then run this script again.')}
sshd -t ||
${quotedInPieces('  fail ', 'The current sshd settings have errors, shown above, so nothing was changed. Fix them, then run this script again.')}
install -d -o root -g root -m 0755 ${dispatchDir}
rm -f ${ZFS_DISPATCH_PATH}.new
cat > ${ZFS_DISPATCH_PATH}.new <<'HLM_DISPATCH'
${dispatcher}HLM_DISPATCH
chown root:root ${ZFS_DISPATCH_PATH}.new
chmod 0755 ${ZFS_DISPATCH_PATH}.new
mv ${ZFS_DISPATCH_PATH}.new ${ZFS_DISPATCH_PATH}

# The primary group is nogroup, so an existing group named ${user} neither stops useradd
# nor gains the user.
if ! getent passwd ${user} >/dev/null; then
  useradd --system --no-create-home --no-user-group --gid nogroup \\
    --home-dir ${ZFS_NODE_HOME} --shell ${ZFS_DISPATCH_PATH} ${user}
fi
# '*' matches no password but, unlike '!', does not lock the account, which sshd would refuse.
usermod --home ${ZFS_NODE_HOME} --shell ${ZFS_DISPATCH_PATH} --password '*' ${user}

install -d -o root -g root -m 0755 ${ZFS_NODE_HOME} ${ZFS_NODE_HOME}/.ssh
rm -f ${ZFS_NODE_HOME}/.ssh/authorized_keys2 ${ZFS_NODE_HOME}/.ssh/authorized_keys.new
${quotedInPieces("printf '%s\\n' ", keyLine, ` > ${ZFS_NODE_HOME}/.ssh/authorized_keys.new`)}
chown root:root ${ZFS_NODE_HOME}/.ssh/authorized_keys.new
chmod 0644 ${ZFS_NODE_HOME}/.ssh/authorized_keys.new
mv ${ZFS_NODE_HOME}/.ssh/authorized_keys.new ${ZFS_NODE_HOME}/.ssh/authorized_keys

install -d -m 0755 /etc/ssh/sshd_config.d
rm -f ${ZFS_SSHD_DROP_IN}.new
cat > ${ZFS_SSHD_DROP_IN}.new <<'HLM_SSHD'
${buildSshdDropIn()}HLM_SSHD
chmod 0644 ${ZFS_SSHD_DROP_IN}.new
mv ${ZFS_SSHD_DROP_IN}.new \\
  ${ZFS_SSHD_DROP_IN}
if ! sshd -t; then
  rm -f ${ZFS_SSHD_DROP_IN}
${quotedInPieces('  fail ', `sshd refused the ${user} settings, so they were removed. The key line still limits the key to the two reads.`)}
fi
if ! sshd -T -C user=${user},host=localhost,addr=127.0.0.1 | grep -qx 'permittty no'; then
${quotedInPieces('  echo ', `sshd does not read /etc/ssh/sshd_config.d, so the ${user} settings do not apply. The key line still limits the key to the two reads.`, ' >&2')}
fi
${RELOAD_SSHD}
  echo 'Reload sshd to apply the ${user} settings.' >&2
fi

found=no
for bin in ${influxdbPaths}; do
  if [ -x "$bin" ]; then found=yes; fi
done
if [ "$found" = no ]; then
  echo 'zpool_influxdb was not found. Update the zfsutils-linux package on this node.' >&2
fi

echo "Host key fingerprint: $(ssh-keygen -lf ${HOST_KEY} | awk '{print $2}')"
`;
}

export const SETUP_SCRIPT_HEREDOC = 'HLM_SETUP';

/**
 * Pasted into a root shell, the heredoc runs the script in a child sh, so a failure ends only that sh.
 * sh parses the whole brace group before running it, and every command in it reads /dev/null, so none can swallow the rest of the pasted text.
 * Running it again replaces everything it installs, which is how a node whose key was refused is repaired.
 */
export function buildSetupScript(input: SetupScriptInput): string {
  return `sh <<'${SETUP_SCRIPT_HEREDOC}'\n{\n${buildSetupBody(input)}} </dev/null\n${SETUP_SCRIPT_HEREDOC}\n`;
}

export const REMOVAL_COMMANDS_HEREDOC = 'HLM_REMOVE';
/** Longer than the dispatcher lets a read run, so only a read that cannot be killed is still there at the end. */
const USERDEL_TRIES = DEFAULT_DISPATCHER_LIMITS.timeoutSeconds + DEFAULT_DISPATCHER_LIMITS.killAfterSeconds + 2;
/** userdel's exit status for a user that a process still uses. */
const USERDEL_BUSY = 8;

/**
 * Removes only what the setup script installs, and can be run again after it stopped partway.
 * The key goes first, so the app cannot open a new connection while userdel waits for the old one's processes.
 * A container's processes can carry hlm's user number, so pkill also asks for this node's namespaces and the names of the app's own processes.
 */
export function buildRemovalCommands(): string {
  const user = ZFS_NODE_USER;
  const home = ZFS_NODE_HOME;
  const dispatchDir = ZFS_DISPATCH_PATH.slice(0, ZFS_DISPATCH_PATH.lastIndexOf('/'));
  return `sh <<'${REMOVAL_COMMANDS_HEREDOC}'
{
# homelab-manager: removes what the setup script installed. Run as root.
set -eu
${SBIN_ON_PATH}
fail() {
  echo "$1" >&2
  exit 1
}
[ "$(id -u)" -eq 0 ] ||
${quotedInPieces('  fail ', NOT_ROOT_MESSAGE)}
case "$(getent passwd ${user})" in
  ''|*:${ZFS_DISPATCH_PATH}) ;;
  *) fail 'The user ${user} does not have the shell the setup script gives it, so nothing was removed.
If ${user} belongs to something else, leave it. If its shell was changed after the setup, run:
    usermod --shell ${ZFS_DISPATCH_PATH} ${user}
Then paste this again.' ;;
esac

# Deletes a file, and one a stopped setup left beside it, only if it holds the setup script's text.
remove_ours() {
  for file in "$1" "$1.new"; do
    if grep -qsF "$2" "$file"; then rm -f "$file"; fi
  done
}

# The key goes first, so the app cannot connect again.
remove_ours ${home}/.ssh/authorized_keys \\
  'command="${ZFS_DISPATCH_PATH}"'

# End the app's open connection, then delete the user. Processes in containers are left alone.
if getent passwd ${user} >/dev/null; then
  loginctl terminate-user ${user} 2>/dev/null || true
fi
tries=0
while getent passwd ${user} >/dev/null; do
  code=0
  why=$(userdel ${user} 2>&1) || code=$?
  [ "$code" -ne 0 ] || break
  if [ "$code" -ne ${USERDEL_BUSY} ]; then
    echo "$why" >&2
    fail 'The user ${user} was not deleted, for the reason above. Fix it, then paste this again.'
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge ${USERDEL_TRIES} ]; then
    echo "$why" >&2
${quotedInPieces('    fail ', `A process still uses ${user}, so the user was not deleted. It may be a read of a pool that hangs, so check zpool status. Once the process has ended, paste this again.`)}
  fi
  pkill --ns $$ --nslist pid,mnt -u ${user} -f \\
    '^sshd(-session)?: ${user}@|^/bin/sh ${ZFS_DISPATCH_PATH} ' \\
    2>/dev/null || true
  sleep 1
done

remove_ours ${ZFS_SSHD_DROP_IN} '${INSTALLED_MARK}'
remove_ours ${ZFS_DISPATCH_PATH} '${INSTALLED_MARK}'
rmdir ${dispatchDir} ${home}/.ssh ${home} 2>/dev/null || true
for path in ${dispatchDir} ${home}; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo "$path was left, because it is in use or holds files the setup script did not create." >&2
  fi
done

reload_sshd() {
  if ! command -v sshd >/dev/null; then return 0; fi
  sshd -t || return 1
  ${RELOAD_SSHD.replaceAll('\n', '\n  ')}
    echo 'Reload sshd to drop the ${user} settings.' >&2
  fi
}
reload_sshd ||
${quotedInPieces('  fail ', `The ${user} user and its files were removed, but sshd was not reloaded, for the reason above. Fix it, then reload sshd.`)}

echo "The app's access was removed from this node."
} </dev/null
${REMOVAL_COMMANDS_HEREDOC}
`;
}
