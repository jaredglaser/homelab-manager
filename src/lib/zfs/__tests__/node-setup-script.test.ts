import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DISPATCH_ENV_PATH,
  DISPATCH_EXIT_MISSING,
  DISPATCH_EXIT_NO_TIMEOUT,
  DISPATCH_EXIT_REFUSED,
  DISPATCH_EXIT_TIMEOUT,
  DEFAULT_DISPATCHER_PATHS,
  ZFS_DISPATCH_PATH,
  ZFS_INFLUXDB_COMMAND,
  ZFS_STATUS_COMMAND,
  buildAuthorizedKeysLine,
  buildDispatcherScript,
  buildRemovalCommands,
  buildSetupScript,
  buildPathGuard,
  buildSshdDropIn,
  SETUP_SCRIPT_MAX_LINE,
  ZFS_SSHD_DROP_IN,
  type SetupScriptInput,
} from '../node-setup-script';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP3uexample';
const REAL_LENGTH_KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'Q'.repeat(43)}`;
const FROM_CHARS = 'abcXYZ019.:/*?!,_-';
const LONGEST_FROM = Array.from({ length: 255 }, (_, index) => FROM_CHARS[index % FROM_CHARS.length]).join('');

let dir: string;
let dispatcher: string;
let missingDispatcher: string;
const { timeout } = DEFAULT_DISPATCHER_PATHS;

function fakeBinary(name: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\nprintf '%s' "${name}"\nfor arg in "$@"; do printf ' [%s]' "$arg"; done\n`);
  chmodSync(path, 0o755);
  return path;
}

/** A zombie counts as ended, since only its exit status is left for its parent to reap. */
function isRunning(pid: number): boolean {
  try {
    return !readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').startsWith('Z');
  } catch {
    return false;
  }
}

function run(script: string, command: string | undefined) {
  const env: Record<string, string> = { PATH: '/usr/bin:/bin' };
  if (command !== undefined) env.SSH_ORIGINAL_COMMAND = command;
  const result = Bun.spawnSync(['/bin/sh', script, '-c', script], { env });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'zfs-dispatch-'));
  const influxdb = fakeBinary('zpool_influxdb');
  const zpool = fakeBinary('zpool');
  dispatcher = join(dir, 'dispatch');
  writeFileSync(dispatcher, buildDispatcherScript({ influxdb: [join(dir, 'absent'), influxdb], zpool: [zpool], timeout }));
  missingDispatcher = join(dir, 'dispatch-missing');
  writeFileSync(missingDispatcher, buildDispatcherScript({ influxdb: [join(dir, 'absent')], zpool: [join(dir, 'absent')], timeout }));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('dispatcher', () => {
  test('runs zpool_influxdb with the fixed arguments, from the first path that exists', () => {
    const result = run(dispatcher, ZFS_INFLUXDB_COMMAND);
    expect(result).toEqual({ code: 0, stdout: 'zpool_influxdb [--no-histograms]', stderr: '' });
  });

  test('runs zpool status with the fixed arguments', () => {
    const result = run(dispatcher, ZFS_STATUS_COMMAND);
    expect(result).toEqual({ code: 0, stdout: 'zpool [status] [-j] [--json-int]', stderr: '' });
  });

  test.each([
    ['no command (an interactive login)', undefined],
    ['an empty command', ''],
    ['a shell', '/bin/sh'],
    ['a pool action', 'zpool destroy tank'],
    ['an extra argument', `${ZFS_STATUS_COMMAND} -v`],
    ['a pool argument', `${ZFS_INFLUXDB_COMMAND} tank`],
    ['the long-running execd form', 'zpool_influxdb --execd --no-histograms'],
    ['a chained command', `${ZFS_STATUS_COMMAND}; id`],
    ['a command after a newline', `${ZFS_STATUS_COMMAND}\nid`],
    ['a trailing newline', `${ZFS_STATUS_COMMAND}\n`],
    ['quoted arguments', `zpool status '-j' "--json-int"`],
    ['command substitution', `zpool status $(id) --json-int`],
    ['a leading space', ` ${ZFS_STATUS_COMMAND}`],
    ['a very long command', `${ZFS_STATUS_COMMAND} ${'x'.repeat(100_000)}`],
  ])('refuses %s without running anything', (_label, command) => {
    const result = run(dispatcher, command);
    expect(result.code).toBe(DISPATCH_EXIT_REFUSED);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('This key may only run the homelab-manager ZFS reads.\n');
  });

  test('runs both commands with a fixed PATH and none of the variables the client sent', () => {
    const envBinary = join(dir, 'print-env');
    writeFileSync(envBinary, '#!/bin/sh\nenv\n');
    chmodSync(envBinary, 0o755);
    const envDispatcher = join(dir, 'dispatch-env');
    writeFileSync(envDispatcher, buildDispatcherScript({ influxdb: [envBinary], zpool: [envBinary], timeout }));
    for (const command of [ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND]) {
      const result = Bun.spawnSync(['/bin/sh', envDispatcher], {
        env: { PATH: '/usr/bin:/bin', SSH_ORIGINAL_COMMAND: command, LANG: 'de_DE.UTF-8', LC_ALL: 'C', LD_PRELOAD: '/tmp/x.so' },
      });
      const vars = result.stdout.toString().trim().split('\n').filter((line) => !line.startsWith('PWD='));
      expect(vars).toEqual([`PATH=${DISPATCH_ENV_PATH}`]);
    }
  });

  const timeouts = ['/usr/bin/timeout', '/usr/bin/gnutimeout', '/usr/lib/cargo/bin/coreutils/timeout']
    .filter((path) => existsSync(path))
    .map((path) => ({ path, version: Bun.spawnSync([path, '--version']).stdout.toString().split('\n')[0] }));

  test('finds a timeout to run the dispatcher under', () => {
    expect(timeouts.length).toBeGreaterThan(0);
  });

  describe.each(timeouts)('under $version ($path)', ({ path }) => {
    test.each([
      ['a command that hangs', 'exec sleep 5'],
      ['a command that ignores SIGTERM', "trap '' TERM\nexec sleep 5"],
    ])('ends %s on the node as a timeout, so a hung read cannot pile up processes there', async (label, body) => {
      const caseDir = mkdtempSync(join(dir, 'timeout-'));
      const hanging = (name: string) => {
        const script = join(caseDir, name);
        writeFileSync(script, `#!/bin/sh\necho $$ > ${script}.pid\n${body}\n`);
        chmodSync(script, 0o755);
        return script;
      };
      const influxdb = hanging('influxdb');
      const zpool = hanging('zpool');
      const limited = join(caseDir, 'dispatch');
      writeFileSync(limited, buildDispatcherScript({ influxdb: [influxdb], zpool: [zpool], timeout: [path] }, { timeoutSeconds: 0.1, killAfterSeconds: 0.1 }));
      for (const [command, script] of [[ZFS_INFLUXDB_COMMAND, influxdb], [ZFS_STATUS_COMMAND, zpool]] as const) {
        const startedAt = performance.now();
        const result = Bun.spawnSync(['/bin/sh', limited], { env: { PATH: '/usr/bin:/bin', SSH_ORIGINAL_COMMAND: command } });
        expect({ label, code: result.exitCode }).toEqual({ label, code: DISPATCH_EXIT_TIMEOUT });
        expect(performance.now() - startedAt).toBeLessThan(1000);
        expect({ label, command, started: existsSync(`${script}.pid`) }).toEqual({ label, command, started: true });
        const pid = Number(readFileSync(`${script}.pid`, 'utf8'));
        // GNU timeout's group SIGKILL can end timeout itself before the command, which then exits a few ms after the dispatcher returns.
        await waitForCondition(() => !isRunning(pid), { timeoutMs: 1000, message: `${label}: process ${pid} still running 1 s after the dispatcher returned` });
      }
    });
  });

  test('gives each command longer on the node than the app waits for it', () => {
    expect(buildDispatcherScript()).toContain(`"$limit" -k 5 15 /usr/bin/env -i PATH=${DISPATCH_ENV_PATH} "$@"`);
  });

  test('finds timeout at a fixed path, not on the PATH sshd passes, and exits with its own status when it is missing', () => {
    const shadowDir = join(dir, 'shadow-bin');
    mkdirSync(shadowDir);
    writeFileSync(join(shadowDir, 'timeout'), '#!/bin/sh\nshift 3\nexec "$@"\n');
    chmodSync(join(shadowDir, 'timeout'), 0o755);
    const noTimeout = join(dir, 'dispatch-no-timeout');
    writeFileSync(noTimeout, buildDispatcherScript({ influxdb: [fakeBinary('zpool_influxdb')], zpool: [fakeBinary('zpool')], timeout: [join(dir, 'absent')] }));
    for (const command of [ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND]) {
      const result = Bun.spawnSync(['/bin/sh', noTimeout], { env: { PATH: `${shadowDir}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: command } });
      expect({ code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }).toEqual({
        code: DISPATCH_EXIT_NO_TIMEOUT,
        stdout: '',
        stderr: 'timeout is not installed on this node.\n',
      });
    }
  });

  test('exits with the missing status when zpool_influxdb is not installed', () => {
    const result = run(missingDispatcher, ZFS_INFLUXDB_COMMAND);
    expect(result).toEqual({ code: DISPATCH_EXIT_MISSING, stdout: '', stderr: 'zpool_influxdb is not installed on this node.\n' });
  });

  test('rejects a candidate path a shell would read as more than a path', () => {
    expect(() => buildDispatcherScript({ influxdb: ['/bin/zpool_influxdb; id'], zpool: ['/sbin/zpool'], timeout })).toThrow();
  });
});

describe('authorized_keys line', () => {
  test('restricts the key to the dispatcher', () => {
    expect(buildAuthorizedKeysLine({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: null })).toBe(
      `restrict,command="${ZFS_DISPATCH_PATH}" ${PUBLIC_KEY} homelab-manager:pve1`,
    );
  });

  test('adds from= only when the worker address is given', () => {
    expect(buildAuthorizedKeysLine({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: '10.0.0.0/24,worker.lan' })).toBe(
      `restrict,command="${ZFS_DISPATCH_PATH}",from="10.0.0.0/24,worker.lan" ${PUBLIC_KEY} homelab-manager:pve1`,
    );
  });

  test.each([
    ['a quote in from=', { nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: '10.0.0.1",command="/bin/sh' }],
    ['a space in from=', { nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: '10.0.0.1 x' }],
    ['a quote in the node name', { nodeName: "pve1'", publicKey: PUBLIC_KEY, allowedFrom: null }],
    ['a public key with a comment', { nodeName: 'pve1', publicKey: `${PUBLIC_KEY} evil`, allowedFrom: null }],
  ])('refuses %s', (_label, input) => {
    expect(() => buildAuthorizedKeysLine(input)).toThrow();
  });
});

/** What sh runs from the pasted text: the lines inside the heredoc and brace group, with `'a'\` + `'b'` pieces joined as sh joins them. */
function insideWrapper(pasted: string): string {
  const lines = pasted.split('\n');
  const head = lines.slice(0, 2).join('\n');
  const tail = lines.slice(-3).join('\n');
  if (head !== "sh <<'HLM_SETUP'\n{" || tail !== '} </dev/null\nHLM_SETUP\n') throw new Error(`Unexpected wrapper:\n${head}\n...\n${tail}`);
  return `${lines.slice(2, -3).join('\n')}\n`.replaceAll("'\\\n'", '');
}

describe('setup script', () => {
  const pasted = buildSetupScript({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: null });
  const script = insideWrapper(pasted);

  test('parses as a POSIX shell script', () => {
    const path = join(dir, 'setup.sh');
    writeFileSync(path, script);
    expect(Bun.spawnSync(['/bin/sh', '-n', path]).exitCode).toBe(0);
  });

  test('gives hlm no password and no login shell, and installs the key line', () => {
    expect(script).toContain(`--shell ${ZFS_DISPATCH_PATH} --password '*' hlm`);
    expect(script).toContain(buildAuthorizedKeysLine({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: null }));
    expect(script).toContain(buildDispatcherScript());
  });

  test('refuses before changing anything on a node without an ed25519 host key or with a foreign hlm user', () => {
    const firstChange = script.indexOf('install -d');
    for (const guard of [
      "fail 'This node has no ed25519 SSH host key, which the app needs. Run:\n    ssh-keygen -A\nThen run this script again.'",
      "fail 'A user named hlm already exists and was not created by this script. Remove or rename it, then run this script again.'",
    ]) {
      expect(script).toContain(guard);
      expect(script.indexOf(guard)).toBeLessThan(firstChange);
    }
  });

  test('creates hlm without a group of its own, so an existing hlm group cannot stop it', () => {
    expect(script).toContain('useradd --system --no-create-home --no-user-group --gid nogroup');
  });

  test('removes a stale authorized_keys2 and pins sshd to the one key file for hlm', () => {
    expect(script).toContain('rm -f /var/lib/hlm/.ssh/authorized_keys2');
    expect(script).toContain(`cat > ${ZFS_SSHD_DROP_IN}.new <<'HLM_SSHD'\n${buildSshdDropIn()}HLM_SSHD`);
    expect(buildSshdDropIn()).toBe(`# Installed by homelab-manager. Applies to the hlm user only.
Match User hlm
    AuthorizedKeysFile /var/lib/hlm/.ssh/authorized_keys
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
`);
    expect(script.indexOf('if ! sshd -t; then')).toBeGreaterThan(script.indexOf(`mv ${ZFS_SSHD_DROP_IN}.new`));
    expect(script.indexOf('if ! sshd -t; then')).toBeLessThan(script.indexOf('systemctl reload ssh'));
  });

  const sshd = Bun.which('sshd', { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' });
  const sshKeygen = Bun.which('ssh-keygen', { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' });
  test.skipIf(!sshd || !sshKeygen || !existsSync('/run/sshd'))('writes a drop-in sshd accepts, which applies to hlm only', () => {
    const hostKey = join(dir, 'host_ed25519');
    rmSync(hostKey, { force: true });
    expect(Bun.spawnSync([sshKeygen!, '-q', '-t', 'ed25519', '-N', '', '-f', hostKey]).exitCode).toBe(0);
    const config = join(dir, 'sshd_config');
    writeFileSync(config, `HostKey ${hostKey}\nUsePAM no\n${buildSshdDropIn()}PermitTTY yes\n`);
    const check = Bun.spawnSync([sshd!, '-t', '-f', config]);
    expect({ code: check.exitCode, stderr: check.stderr.toString() }).toEqual({ code: 0, stderr: '' });
    const forUser = (user: string) => Bun.spawnSync([sshd!, '-T', '-f', config, '-C', `user=${user},host=localhost,addr=127.0.0.1`]).stdout.toString();
    expect(forUser('hlm')).toContain('permittty no');
    expect(forUser('hlm')).toContain('allowtcpforwarding no');
    expect(forUser('root')).toContain('permittty yes');
  });

  test('stops on a guarded path that is a link, owned by another user or writable by one, before anything chowns or deletes through it', () => {
    const base = mkdtempSync(join(tmpdir(), 'zfs-guard-'));
    try {
      const root = process.getuid?.() === 0;
      const linked = join(base, 'linked');
      const foreign = join(base, 'foreign');
      const missing = join(base, 'missing');
      const owned = join(base, 'owned');
      const shared = join(base, 'shared');
      const open = join(base, 'open');
      symlinkSync('/etc', linked);
      mkdirSync(foreign);
      mkdirSync(owned);
      mkdirSync(shared);
      mkdirSync(open);
      chmodSync(owned, 0o755);
      chmodSync(shared, 0o2775);
      chmodSync(open, 0o757);
      if (root) chownSync(foreign, 65534, 65534);
      const guard = (path: string) => Bun.spawnSync(['/bin/sh', '-c', `fail() { echo "$1" >&2; exit 1; }\n${buildPathGuard([path])}echo passed`]);
      const refused = (path: string) => ({ code: 1, stdout: '', stderr: `${path} is a link or is not owned by root. Remove it, then run this script again.\n` });

      const linkedRun = guard(linked);
      expect({ code: linkedRun.exitCode, stdout: linkedRun.stdout.toString(), stderr: linkedRun.stderr.toString() }).toEqual(refused(linked));
      const foreignRun = guard(foreign);
      expect({ code: foreignRun.exitCode, stdout: foreignRun.stdout.toString(), stderr: foreignRun.stderr.toString() }).toEqual(refused(foreign));
      expect(guard(missing).stdout.toString()).toBe('passed\n');
      if (root) {
        expect(guard(owned).stdout.toString()).toBe('passed\n');
        for (const writable of [shared, open]) {
          const run = guard(writable);
          expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({
            code: 1,
            stderr: `${writable} can be changed by users other than root. To remove write access for everyone but root, run:\n    chmod go-w ${writable}\nThen run this script again.\n`,
          });
        }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('runs the path guard on the dispatcher directory and its parents, the home and .ssh before the first install', () => {
    const guard = buildPathGuard(['/usr/local', '/usr/local/libexec', '/usr/local/libexec/homelab-manager', '/var/lib/hlm', '/var/lib/hlm/.ssh']);
    expect(script).toContain(guard);
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf('install -d'));
  });

  describe('run under umask 0000 against a scratch root, with the system commands stubbed', () => {
    let root: string;
    let log: string;
    let stubs: string;
    let stubsWithoutSbin: string;
    const SBIN_COMMANDS = ['sshd', 'useradd', 'usermod'];

    const STUBS: Record<string, string> = {
      id: 'echo 0',
      getent: 'exit 2',
      useradd: 'echo "useradd $*" >> "$LOG"',
      usermod: 'echo "usermod $*" >> "$LOG"',
      stat: 'case "$*" in *%u*) echo 0 ;; *) exec /usr/bin/stat "$@" ;; esac',
      install: 'echo "install $*" >> "$LOG"\nargs=""\nwhile [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) args="$args $1"; shift ;; esac; done\nexec /usr/bin/install $args',
      chown: 'for last; do :; done\necho "mode $(/usr/bin/stat -c %a "$last") $last" >> "$LOG"',
      chmod: 'for last; do :; done\necho "mode $(/usr/bin/stat -c %a "$last") $last" >> "$LOG"\nexec /bin/chmod "$@"',
      mv: 'echo "mode $(/usr/bin/stat -c %a "$1") $1" >> "$LOG"\nexec /bin/mv "$@"',
      sshd: 'case "$1" in -t) if [ -n "${SSHD_BROKEN-}" ]; then echo "/etc/ssh/sshd_config line 3: Bad configuration option: BogusDirective" >&2; exit 255; fi ;; -T) echo "permittty no" ;; esac',
      systemctl: 'exit 3',
      'ssh-keygen': 'echo "256 SHA256:scratch root@node (ED25519)"',
    };

    function scratchScript(text = script): string {
      return text.replace('PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin"', `PATH="$PATH:${root}/sbin"`).replaceAll('/usr/local', `${root}/usr/local`).replaceAll('/var/lib/hlm', `${root}/var/lib/hlm`).replaceAll('/etc/ssh', `${root}/etc/ssh`);
    }

    function runSetup(env: Record<string, string> = {}, stubDir = stubs) {
      const path = join(root, 'setup.sh');
      writeFileSync(path, scratchScript());
      const result = Bun.spawnSync(['/bin/sh', '-c', 'umask 0000; exec /bin/sh "$0"', path], {
        env: { PATH: `${stubDir}:/usr/bin:/bin`, LOG: log, ...env },
      });
      return { code: result.exitCode, stderr: result.stderr.toString(), log: existsSync(log) ? readFileSync(log, 'utf-8') : '' };
    }

    function writeStub(stubDir: string, name: string, body = STUBS[name]) {
      writeFileSync(join(stubDir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(stubDir, name), 0o755);
    }

    function stubDirWith(name: string, bodyFor: (stub: string) => string): string {
      const stubDir = join(dir, name);
      mkdirSync(stubDir, { recursive: true });
      for (const stub of Object.keys(STUBS)) writeStub(stubDir, stub, bodyFor(stub));
      return stubDir;
    }

    const STILL_OPEN = 'the shell the text was pasted into is still running';

    /** Runs the text as the shell it is pasted into would, then a command after it, which runs only if that shell is still there. */
    function runPasted(text: string, stubDir = stubs) {
      const result = Bun.spawnSync(['/bin/sh', '-c', `${scratchScript(text)}echo '${STILL_OPEN}'\n`], {
        env: { PATH: `${stubDir}:/usr/bin:/bin`, LOG: log },
      });
      return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString(), log: existsSync(log) ? readFileSync(log, 'utf-8') : '' };
    }

    beforeAll(() => {
      stubs = join(dir, 'stubs');
      stubsWithoutSbin = join(dir, 'stubs-without-sbin');
      mkdirSync(stubs);
      mkdirSync(stubsWithoutSbin);
      for (const name of Object.keys(STUBS)) {
        writeStub(stubs, name);
        if (!SBIN_COMMANDS.includes(name)) writeStub(stubsWithoutSbin, name);
      }
    });

    function freshRoot() {
      root = mkdtempSync(join(tmpdir(), 'zfs-setup-root-'));
      log = join(root, 'log');
      for (const sub of ['usr/local/libexec', 'etc/ssh']) {
        mkdirSync(join(root, sub), { recursive: true });
      }
      for (const sub of ['usr', 'usr/local', 'usr/local/libexec', 'etc', 'etc/ssh']) chmodSync(join(root, sub), 0o755);
      writeFileSync(join(root, 'etc/ssh/ssh_host_ed25519_key.pub'), 'ssh-ed25519 AAAA host\n');
    }

    test('never leaves a file it writes open to other users, and ends with the modes and owners it sets', () => {
      freshRoot();
      try {
        const result = runSetup();
        expect(result.code).toBe(0);
        const seen = result.log.split('\n').filter((line) => line.startsWith('mode '));
        expect(seen.length).toBeGreaterThanOrEqual(6);
        for (const line of seen) {
          const mode = Number.parseInt(line.split(' ')[1], 8);
          expect({ line, writableByOthers: (mode & 0o022) !== 0 }).toEqual({ line, writableByOthers: false });
        }
        const mode = (path: string) => (statSync(join(root, path)).mode & 0o7777).toString(8);
        expect({
          dispatcher: mode('usr/local/libexec/homelab-manager/zfs-read'),
          home: mode('var/lib/hlm'),
          ssh: mode('var/lib/hlm/.ssh'),
          authorizedKeys: mode('var/lib/hlm/.ssh/authorized_keys'),
          dropIn: mode('etc/ssh/sshd_config.d/homelab-manager-hlm.conf'),
        }).toEqual({ dispatcher: '755', home: '755', ssh: '755', authorizedKeys: '644', dropIn: '644' });
        expect(result.log).toContain(`install -d -o root -g root -m 0755 ${root}/var/lib/hlm ${root}/var/lib/hlm/.ssh\n`);
        expect(result.log).toContain(`install -d -o root -g root -m 0755 ${root}/usr/local/libexec/homelab-manager\n`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('finds sshd, useradd and usermod in sbin when the root shell came from a plain su without sbin in PATH', () => {
      freshRoot();
      try {
        mkdirSync(join(root, 'sbin'));
        for (const name of SBIN_COMMANDS) writeStub(join(root, 'sbin'), name);
        const result = runSetup({}, stubsWithoutSbin);
        expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: 'Reload sshd to apply the hlm settings.\nzpool_influxdb was not found. Update the zfsutils-linux package on this node.\n' });
        expect(result.log).toContain('useradd --system');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('asks for openssh-server first on a node without an SSH server, which has no host key either, and changes nothing', () => {
      freshRoot();
      try {
        rmSync(join(root, 'etc/ssh/ssh_host_ed25519_key.pub'));
        expect(runSetup({}, stubsWithoutSbin)).toEqual({
          code: 1,
          stderr: 'sshd is not installed on this node. Install the openssh-server package, then run this script again.\n',
          log: '',
        });
        expect(existsSync(join(root, 'usr/local/libexec/homelab-manager'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('stops before changing anything when the sshd settings are already broken, and says so', () => {
      freshRoot();
      try {
        const result = runSetup({ SSHD_BROKEN: '1' });
        expect(result).toEqual({
          code: 1,
          stderr: '/etc/ssh/sshd_config line 3: Bad configuration option: BogusDirective\nThe current sshd settings have errors, shown above, so nothing was changed. Fix them, then run this script again.\n',
          log: '',
        });
        expect(existsSync(join(root, 'var/lib/hlm'))).toBe(false);
        expect(existsSync(join(root, 'usr/local/libexec/homelab-manager'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('pasted, runs, ends with the fingerprint and leaves the shell it was pasted into open', () => {
      freshRoot();
      try {
        const result = runPasted(pasted);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe(`Host key fingerprint: SHA256:scratch\n${STILL_OPEN}\n`);
        expect(readFileSync(join(root, 'var/lib/hlm/.ssh/authorized_keys'), 'utf-8')).toBe(
          `${buildAuthorizedKeysLine({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: null }).replace('/usr/local', `${root}/usr/local`)}\n`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('pasted as a user who is not root, says how to become root, changes nothing, and leaves the shell open', () => {
      freshRoot();
      try {
        const notRoot = stubDirWith('stubs-not-root', (stub) => (stub === 'id' ? 'echo 1000' : STUBS[stub]));
        expect(runPasted(pasted, notRoot)).toEqual({
          code: 0,
          stdout: `${STILL_OPEN}\n`,
          stderr: 'Run this as root. Switch to root with su -, or sudo -i where root has no password (as on Ubuntu), then paste it again.\n',
          log: '',
        });
        expect(existsSync(join(root, 'usr/local/libexec/homelab-manager'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test('stopping partway ends only the pasted block, and its message stays on screen', () => {
      freshRoot();
      try {
        const broken = stubDirWith('stubs-broken-sshd', (stub) => (stub === 'sshd' ? 'echo "/etc/ssh/sshd_config line 3: Bad configuration option: BogusDirective" >&2\nexit 255' : STUBS[stub]));
        const result = runPasted(pasted, broken);
        expect(result.stdout).toBe(`${STILL_OPEN}\n`);
        expect(result.stderr).toEndWith('The current sshd settings have errors, shown above, so nothing was changed. Fix them, then run this script again.\n');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // dash reads its script 8 KiB at a time, so only bash, which reads a pipe a byte at a time, shows a command eating the rest.
    test.each(['/bin/dash', '/bin/bash'].filter((shell) => existsSync(shell)))('a command that reads standard input cannot swallow the rest of the pasted script, with sh as %s', (shell) => {
      const readingStdin = stubDirWith(`stubs-reading-stdin-${shell.slice(5)}`, (stub) => `cat > /dev/null\n${STUBS[stub]}`);
      writeStub(readingStdin, 'sh', `exec ${shell} "$@"`);
      const withoutGroup = pasted.replace("sh <<'HLM_SETUP'\n{\n", "sh <<'HLM_SETUP'\n").replace('} </dev/null\nHLM_SETUP\n', 'HLM_SETUP\n');
      const cases: [string, string, boolean][] = [['grouped', pasted, true]];
      if (shell === '/bin/bash') cases.push(['without the group', withoutGroup, false]);
      for (const [label, text, expected] of cases) {
        freshRoot();
        try {
          const result = runPasted(text, readingStdin);
          expect({ label, ranToTheEnd: result.stdout === `Host key fingerprint: SHA256:scratch\n${STILL_OPEN}\n` }).toEqual({ label, ranToTheEnd: expected });
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    });

    test('running it again on a node it already set up replaces what it installed and ends with the fingerprint again', () => {
      freshRoot();
      try {
        const first = runPasted(pasted);
        const installed = ['usr/local/libexec/homelab-manager/zfs-read', 'var/lib/hlm/.ssh/authorized_keys', 'etc/ssh/sshd_config.d/homelab-manager-hlm.conf']
          .map((path) => readFileSync(join(root, path), 'utf-8'));
        writeFileSync(join(root, 'var/lib/hlm/.ssh/authorized_keys'), 'a key line someone changed\n');
        writeFileSync(join(root, 'var/lib/hlm/.ssh/authorized_keys2'), 'a second key file\n');
        const second = runPasted(pasted);
        expect(second).toEqual({ ...first, log: second.log });
        expect(second.stdout).toEndWith(`Host key fingerprint: SHA256:scratch\n${STILL_OPEN}\n`);
        expect(['usr/local/libexec/homelab-manager/zfs-read', 'var/lib/hlm/.ssh/authorized_keys', 'etc/ssh/sshd_config.d/homelab-manager-hlm.conf']
          .map((path) => readFileSync(join(root, path), 'utf-8'))).toEqual(installed);
        expect(existsSync(join(root, 'var/lib/hlm/.ssh/authorized_keys2'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    describe('removal commands', () => {
      const KEY_LINE = 'var/lib/hlm/.ssh/authorized_keys';
      const DROP_IN = 'etc/ssh/sshd_config.d/homelab-manager-hlm.conf';
      const OURS = `hlm:x:999:65534::/var/lib/hlm:${ZFS_DISPATCH_PATH}`;
      const removal = buildRemovalCommands();

      /** The passwd entry is a file in the scratch root, which the userdel stub deletes. */
      function removalStubs(name: string, overrides: Record<string, string> = {}) {
        const bodies: Record<string, string> = {
          ...STUBS,
          getent: 'cat "$PASSWD" 2>/dev/null || exit 2',
          loginctl: 'echo "loginctl $*" >> "$LOG"',
          pkill: 'echo "pkill $*" >> "$LOG"',
          sleep: 'exit 0',
          systemctl: 'case "$*" in *is-active*) exit 0 ;; esac\necho "systemctl $*" >> "$LOG"',
          userdel: 'echo "userdel $*" >> "$LOG"\n/bin/rm "$PASSWD"',
          ...overrides,
        };
        const stubDir = join(dir, name);
        mkdirSync(stubDir, { recursive: true });
        for (const [stub, body] of Object.entries(bodies)) writeStub(stubDir, stub, body);
        return stubDir;
      }

      function runRemoval(stubDir: string) {
        const result = Bun.spawnSync(['/bin/sh', '-c', `${scratchScript(removal)}echo '${STILL_OPEN}'\n`], {
          env: { PATH: `${stubDir}:/usr/bin:/bin`, LOG: log, PASSWD: join(root, 'passwd') },
        });
        return { stdout: result.stdout.toString(), stderr: result.stderr.toString(), log: existsSync(log) ? readFileSync(log, 'utf-8') : '' };
      }

      function filesUnder(path: string): string[] {
        return [...new Bun.Glob('**/*').scanSync({ cwd: path, dot: true, onlyFiles: false })].filter((file) => !['log', 'passwd'].includes(file)).sort((a, b) => a.localeCompare(b));
      }

      function setUpNode(passwd = OURS) {
        freshRoot();
        const before = filesUnder(root);
        expect(runPasted(pasted).code).toBe(0);
        rmSync(log);
        writeFileSync(join(root, 'passwd'), `${passwd.replace('/usr/local', `${root}/usr/local`)}\n`);
        return before;
      }

      test('delete every file the setup script wrote and the user, reload sshd, and can be pasted again', () => {
        const before = setUpNode();
        try {
          const stubDir = removalStubs('stubs-removal');
          const first = runRemoval(stubDir);
          expect(first).toEqual({
            stdout: `The app's access was removed from this node.\n${STILL_OPEN}\n`,
            stderr: '',
            log: 'loginctl terminate-user hlm\nuserdel hlm\nsystemctl reload ssh\n',
          });
          const kept = ['etc/ssh/sshd_config.d', 'var', 'var/lib'];
          expect(filesUnder(root)).toEqual([...before, ...kept].sort((a, b) => a.localeCompare(b)));
          expect(runRemoval(stubDir).stdout).toBe(first.stdout);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('take the key away first, then try userdel until the open connection has ended, killing nothing by user number', () => {
        setUpNode();
        try {
          const key = join(root, KEY_LINE);
          const result = runRemoval(removalStubs('stubs-removal-busy', {
            loginctl: `[ -e ${key} ] && echo "key still there" >> "$LOG"\nexit 1`,
            userdel: 'echo "userdel $*" >> "$LOG"\n[ "$(grep -c userdel "$LOG")" -ge 7 ] || { echo "user hlm is currently used by process 1" >&2; exit 8; }\n/bin/rm "$PASSWD"',
          }));
          expect(result.stderr).toBe('');
          expect(result.log.match(/^userdel hlm$/gm)).toHaveLength(7);
          expect(result.log).not.toMatch(/kill/);
          expect(result.log).not.toContain('key still there');
          expect(existsSync(join(root, 'passwd'))).toBe(false);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('stop with a reason when a process of hlm cannot be ended, with the key already gone', () => {
        setUpNode();
        try {
          const result = runRemoval(removalStubs('stubs-removal-stuck', { userdel: 'echo "userdel: user hlm is currently used by process 1" >&2\nexit 8' }));
          expect(result.stdout).toBe(`${STILL_OPEN}\n`);
          expect(result.stderr).toBe('userdel: user hlm is currently used by process 1\nA process still uses hlm, so the user was not deleted. It may be a read of a pool that hangs, so check zpool status. Once the process has ended, paste this again.\n');
          expect(existsSync(join(root, KEY_LINE))).toBe(false);
          expect(existsSync(join(root, DROP_IN))).toBe(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test.each([
        ['a user named hlm the setup script did not create', 'hlm:x:1000:1000::/var/lib/hlm:/bin/bash', {}, `The user hlm does not have the shell the setup script gives it, so nothing was removed.\nIf hlm belongs to something else, leave it. If its shell was changed after the setup, run:\n    usermod --shell ${ZFS_DISPATCH_PATH} hlm\nThen paste this again.\n`],
        ['a shell that is not root', OURS, { id: 'echo 1000' }, 'Run this as root. Switch to root with su -, or sudo -i where root has no password (as on Ubuntu), then paste it again.\n'],
      ])('change nothing for %s', (_label, passwd, overrides, stderr) => {
        setUpNode(passwd);
        try {
          const before = filesUnder(root);
          expect(runRemoval(removalStubs('stubs-removal-refused', overrides))).toEqual({ stdout: `${STILL_OPEN}\n`, stderr: stderr.replace('/usr/local', `${root}/usr/local`), log: '' });
          expect(filesUnder(root)).toEqual(before);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('stop at once with the reason when userdel fails for another reason than a running process', () => {
        setUpNode();
        try {
          const result = runRemoval(removalStubs('stubs-removal-locked', { userdel: 'echo "userdel $*" >> "$LOG"\necho "userdel: cannot lock /etc/passwd; try again later." >&2\nexit 1' }));
          expect(result).toEqual({
            stdout: `${STILL_OPEN}\n`,
            stderr: 'userdel: cannot lock /etc/passwd; try again later.\nThe user hlm was not deleted, for the reason above. Fix it, then paste this again.\n',
            log: 'loginctl terminate-user hlm\nuserdel hlm\n',
          });
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('leave files the setup script did not write, and name what is left', () => {
        setUpNode();
        try {
          writeFileSync(join(root, 'var/lib/hlm/data'), 'mine');
          writeFileSync(join(root, KEY_LINE), 'ssh-ed25519 AAAA someone\n');
          writeFileSync(join(root, 'usr/local/libexec/homelab-manager/zfs-read'), 'mine');
          writeFileSync(join(root, DROP_IN), 'Match User hlm\n');
          const result = runRemoval(removalStubs('stubs-removal-foreign-files'));
          expect(result.stdout).toBe(`The app's access was removed from this node.\n${STILL_OPEN}\n`);
          expect(result.stderr).toBe(['/usr/local/libexec/homelab-manager', '/var/lib/hlm', `/${DROP_IN}`].map((path) => `${root}${path} was left, because it is in use or its content is not from the setup script.\n`).join(''));
          for (const path of ['var/lib/hlm/data', KEY_LINE, DROP_IN, 'usr/local/libexec/homelab-manager/zfs-read']) expect({ path, kept: existsSync(join(root, path)) }).toEqual({ path, kept: true });
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test.each([
        ['its settings have an error', { sshd: 'echo "zz.conf: line 1: Bad configuration option: Bogus" >&2\nexit 255' }, 'zz.conf: line 1: Bad configuration option: Bogus\n', false],
        ['the reload fails', { systemctl: 'case "$*" in *is-active*) exit 0 ;; esac\necho "systemctl $*" >> "$LOG"\necho "Job for ssh.service failed." >&2\nexit 1' }, 'Job for ssh.service failed.\n', true],
      ])('say that sshd was not reloaded when %s', (_label, overrides, reason, reloadTried) => {
        setUpNode();
        try {
          const result = runRemoval(removalStubs('stubs-removal-reload', overrides));
          expect(result.stdout).toBe(`${STILL_OPEN}\n`);
          expect(result.stderr).toBe(`${reason}The hlm user and its files were removed, but sshd was not reloaded, for the reason above. Fix it, then reload sshd.\n`);
          expect(result.log.includes('systemctl reload')).toBe(reloadTried);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('neither test nor reload an sshd that does not run, so its missing /run/sshd is no error', () => {
        setUpNode();
        try {
          const result = runRemoval(removalStubs('stubs-removal-sshd-off', { systemctl: 'exit 3', sshd: 'echo "Missing privilege separation directory: /run/sshd" >&2\nexit 255' }));
          expect(result.stdout).toBe(`The app's access was removed from this node.\n${STILL_OPEN}\n`);
          expect(result.stderr).toBe('If sshd is running, reload it to drop the hlm settings.\n');
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });

      test('fit the line limit and stand word for word in the self-hosting guide', () => {
        expect(removal.split('\n').filter((line) => line.length > SETUP_SCRIPT_MAX_LINE)).toEqual([]);
        expect(readFileSync(join(import.meta.dir, '../../../../self-hosting/README.md'), 'utf-8')).toContain(`\`\`\`sh\n${removal}\`\`\`\n`);
      });
    });

    test('writes the longest name and worker address in pieces that fit a line, and the node gets the one key line', () => {
      const input: SetupScriptInput = { nodeName: 'n'.repeat(100), publicKey: REAL_LENGTH_KEY, allowedFrom: LONGEST_FROM };
      const longest = buildSetupScript(input);
      const start = longest.indexOf("printf '%s\\n' ");
      const keyPieces = longest.slice(start, longest.indexOf(' > /var/lib/hlm/.ssh/authorized_keys.new\n', start)).split('\n');
      expect(keyPieces.length).toBeGreaterThan(3);
      for (const line of keyPieces) expect({ line, fits: line.length <= SETUP_SCRIPT_MAX_LINE }).toEqual({ line, fits: true });
      freshRoot();
      try {
        expect(runPasted(longest).code).toBe(0);
        expect(readFileSync(join(root, 'var/lib/hlm/.ssh/authorized_keys'), 'utf-8')).toBe(
          `${buildAuthorizedKeysLine(input).replace('/usr/local', `${root}/usr/local`)}\n`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  test('ends by printing the ed25519 host key fingerprint', () => {
    const lines = script.trimEnd().split('\n');
    expect(lines.at(-1)).toBe(
      `echo "Host key fingerprint: $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')"`,
    );
  });
});

describe('pasted text', () => {
  test('wraps the script in a heredoc that runs it in its own sh, so pasting the text runs it', () => {
    const lines = buildSetupScript({ nodeName: 'pve1', publicKey: PUBLIC_KEY, allowedFrom: null }).split('\n');
    expect([lines[0], lines[1], lines.at(-3), lines.at(-2), lines.at(-1)]).toEqual(["sh <<'HLM_SETUP'", '{', '} </dev/null', 'HLM_SETUP', '']);
  });

  function* inputs(): Generator<SetupScriptInput> {
    let seed = 7;
    const next = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    const nameChars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
    for (const allowedFrom of [null, '10.0.0.5', '10.0.0.0/24,worker.lan,!10.0.0.9', 'fe80::1', LONGEST_FROM, 'a'.repeat(255), ','.repeat(255)]) {
      for (const nodeName of ['p', 'pve1', 'n'.repeat(100), '-'.repeat(100)]) {
        yield { nodeName, publicKey: REAL_LENGTH_KEY, allowedFrom };
      }
    }
    for (let i = 0; i < 300; i++) {
      const nodeName = Array.from({ length: 1 + next(100) }, () => nameChars[next(nameChars.length)]).join('');
      const allowedFrom = next(5) === 0 ? null : Array.from({ length: 1 + next(255) }, () => FROM_CHARS[next(FROM_CHARS.length)]).join('');
      yield { nodeName, publicKey: next(2) === 0 ? REAL_LENGTH_KEY : PUBLIC_KEY, allowedFrom };
    }
  }

  test('keeps every line within the limit, with no tab a shell would read as completion, and the key line whole once sh joins it', () => {
    expect(SETUP_SCRIPT_MAX_LINE).toBe(100);
    for (const input of inputs()) {
      const text = buildSetupScript(input);
      const long = text.split('\n').filter((line) => line.length > SETUP_SCRIPT_MAX_LINE);
      expect({ input, long, tab: text.includes('\t') }).toEqual({ input, long: [], tab: false });
      expect(insideWrapper(text)).toContain(`printf '%s\\n' '${buildAuthorizedKeysLine(input)}' > /var/lib/hlm/.ssh/authorized_keys.new\n`);
    }
  });
});
