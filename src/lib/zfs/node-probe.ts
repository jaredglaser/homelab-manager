import type { ZfsNodeFailure } from '@/lib/zfs/node-state';
import { DISPATCH_EXIT_MISSING, ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND } from '@/lib/zfs/node-setup-script';
import { readZpoolStatus } from '@/lib/zfs/zpool-status';
import { parseInfluxLine } from '@/lib/zfs/zpool-influxdb';
import { ZfsSshError, printableNodeText, realZfsTimer, type ZfsExecResult, type ZfsTimer, type ZfsSshSession, type ZfsSshTarget, type ZfsSshTransport } from '@/lib/zfs/ssh-transport';

export const PROBE_TIMEOUT_MS = 10_000;

export function failureFromError(err: unknown): ZfsNodeFailure {
  if (!(err instanceof ZfsSshError)) return 'error';
  switch (err.kind) {
    case 'unreachable':
      return 'unreachable';
    case 'host_key':
      return 'host_key_changed';
    case 'key_refused':
      return 'key_refused';
    case 'no_ed25519_key':
      return 'no_ed25519_key';
    case 'timeout':
      return 'timeout';
    case 'error':
      return 'error';
  }
}

/** OpenZFS before 2.3 has no `zpool status -j`. The dispatcher clears the locale, so zpool's refusal is always in English. */
export function statusExitFailure(stderr: string): ZfsNodeFailure {
  return stderr.includes("invalid option 'j'") ? 'openzfs_too_old' : 'error';
}

export type ScanResult = { ok: true; fingerprint: string } | { ok: false; failure: ZfsNodeFailure };

/** Reads the node's host key without authenticating, so nothing runs on a node whose key is not confirmed. */
export async function scanHostKey(transport: ZfsSshTransport, target: ZfsSshTarget): Promise<ScanResult> {
  try {
    const session = await transport.connect(target, { acceptHostKey: () => false, timeoutMs: PROBE_TIMEOUT_MS });
    session.close();
    return { ok: false, failure: 'error' };
  } catch (err) {
    if (err instanceof ZfsSshError && err.kind === 'host_key' && err.fingerprint !== null) {
      return { ok: true, fingerprint: err.fingerprint };
    }
    return { ok: false, failure: failureFromError(err) };
  }
}

export type VerifyResult =
  | { ok: true; pools: string[] }
  | { ok: false; failure: ZfsNodeFailure; fingerprint: string | null };

/** Waits for one zpool_influxdb run. A run blocked on a suspended pool cannot be killed, and the caller closes the session either way. */
function runInflux(session: ZfsSshSession, timer: ZfsTimer): Promise<ZfsExecResult> {
  return new Promise<ZfsExecResult>((resolve, reject) => {
    let cancel = () => {};
    session.exec(ZFS_INFLUXDB_COMMAND, null).then(
      (result) => {
        cancel();
        resolve(result);
      },
      (err: unknown) => {
        cancel();
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
    cancel = timer(() => reject(new ZfsSshError('timeout', 'zpool_influxdb did not answer')), PROBE_TIMEOUT_MS);
  });
}

async function runBothReads(session: ZfsSshSession, timer: ZfsTimer): Promise<VerifyResult> {
  const status = await session.exec(ZFS_STATUS_COMMAND, PROBE_TIMEOUT_MS);
  if (status.code !== 0) {
    console.error(`[zfs-node-probe] zpool status exited with ${status.code}: ${printableNodeText(status.stderr.trim())}`);
    return { ok: false, failure: statusExitFailure(status.stderr), fingerprint: null };
  }
  const pools = readZpoolStatus(status.stdout).map((pool) => pool.name);
  const influx = await runInflux(session, timer);
  if (influx.code === DISPATCH_EXIT_MISSING) return { ok: false, failure: 'influxdb_missing', fingerprint: null };
  const printed = influx.stdout.split('\n').some((line) => parseInfluxLine(line).kind === 'stats');
  if (!printed && (influx.code !== 0 || pools.length > 0)) {
    console.error(`[zfs-node-probe] zpool_influxdb exited with ${influx.code ?? 'no code'}: ${printableNodeText(influx.stderr.trim())}`);
    return { ok: false, failure: 'error', fingerprint: null };
  }
  return { ok: true, pools };
}

/** Connects with the pinned key only and runs both reads once, for the verify step. */
export async function verifyNode(
  transport: ZfsSshTransport,
  target: ZfsSshTarget,
  pinnedFingerprint: string,
  timer: ZfsTimer = realZfsTimer,
): Promise<VerifyResult> {
  let session: ZfsSshSession;
  try {
    session = await transport.connect(target, {
      acceptHostKey: (fingerprint) => fingerprint === pinnedFingerprint,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (err) {
    const failure = failureFromError(err);
    const fingerprint = err instanceof ZfsSshError ? err.fingerprint : null;
    return { ok: false, failure: failure === 'no_ed25519_key' ? 'host_key_changed' : failure, fingerprint };
  }
  try {
    return await runBothReads(session, timer);
  } catch (err) {
    console.error('[zfs-node-probe] reading the node failed:', printableNodeText(err instanceof Error ? err.message : String(err)));
    return { ok: false, failure: failureFromError(err), fingerprint: null };
  } finally {
    session.close();
  }
}
