import { describe, expect, test } from 'bun:test';
import { waitForCondition } from '@/lib/test/wait-for-condition';
import { EMPTY_STATUS, FakeZfsTransport, ManualTimer, immediateTimer } from '@/lib/test/fake-zfs-ssh';
import { DISPATCH_EXIT_MISSING } from '@/lib/zfs/node-setup-script';
import { MAX_EXEC_OUTPUT_BYTES, ZfsSshError } from '@/lib/zfs/ssh-transport';
import { failureFromError, scanHostKey, statusExitFailure, verifyNode } from '../node-probe';

const target = { host: 'pve1.lan', port: 22, username: 'hlm', privateKey: 'key' };
const TANK = JSON.stringify({ pools: { tank: { name: 'tank', state: 'ONLINE', vdevs: { tank: { name: 'tank', vdevs: {} } } } } });
const TANK_LINE = 'zpool_stats,name=tank,state=ONLINE,vdev=root alloc=1u,free=1u,size=2u,read_bytes=0u,read_errors=0u,read_ops=0u,write_bytes=0u,write_errors=0u,write_ops=0u,checksum_errors=0u,fragmentation=0u 1\n';

describe('node probe', () => {
  test('maps every transport failure to a node state', () => {
    expect(failureFromError(new ZfsSshError('unreachable', 'x'))).toBe('unreachable');
    expect(failureFromError(new ZfsSshError('host_key', 'x'))).toBe('host_key_changed');
    expect(failureFromError(new ZfsSshError('key_refused', 'x'))).toBe('key_refused');
    expect(failureFromError(new ZfsSshError('no_ed25519_key', 'x'))).toBe('no_ed25519_key');
    expect(failureFromError(new ZfsSshError('timeout', 'x'))).toBe('timeout');
    expect(failureFromError(new ZfsSshError('error', 'x'))).toBe('error');
    expect(failureFromError(new Error('anything else'))).toBe('error');
  });

  test('reads the host key on the scan without logging in', async () => {
    const transport = new FakeZfsTransport({ fingerprint: 'SHA256:first-seen' });
    expect(await scanHostKey(transport, target)).toEqual({ ok: true, fingerprint: 'SHA256:first-seen' });
    expect(transport.sessions).toHaveLength(0);
  });

  test('reports an unreachable node on the scan', async () => {
    const transport = new FakeZfsTransport();
    transport.connect = () => Promise.reject(new ZfsSshError('unreachable', 'ECONNREFUSED'));
    expect(await scanHostKey(transport, target)).toEqual({ ok: false, failure: 'unreachable' });
  });

  test('reads the pools and waits for zpool_influxdb to answer', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influx: () => TANK_LINE });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: true, pools: ['tank'] });
  });

  test('reports zpool status output it cannot read as a failed read', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: 'no pools available', stderr: '' } });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'error', fingerprint: null });
  });

  test('reports zpool status exiting with an error as a failed read, without running zpool_influxdb', async () => {
    const transport = new FakeZfsTransport({ status: { code: 1, stdout: '', stderr: 'internal error' } });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'error', fingerprint: null });
    expect(transport.sessions[0].influxRuns).toBe(0);
  });

  test('reports a node whose zpool has no status -j as running an OpenZFS release too old to read', async () => {
    const stderr = "invalid option 'j'\nusage:\n\tstatus [-c [script1,script2,...]] [-DegiLpPstvx] [-T d|u] [pool] ...\n";
    const transport = new FakeZfsTransport({ status: { code: 2, stdout: '', stderr } });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'openzfs_too_old', fingerprint: null });
    expect(transport.sessions[0].influxRuns).toBe(0);
    expect(statusExitFailure('cannot open /dev/zfs: Permission denied')).toBe('error');
  });

  test('reports zpool_influxdb exiting without a sample as a failed read', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influxExit: 1 });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'error', fingerprint: null });
  });

  test('refuses a node presenting another key than the pinned one, with the key it presented', async () => {
    const transport = new FakeZfsTransport({ fingerprint: 'SHA256:other' });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'host_key_changed', fingerprint: 'SHA256:other' });
    expect(transport.sessions).toHaveLength(0);
  });

  test('reports a node that offers no ed25519 key on the verify step as a changed host key, with the key it offered', async () => {
    const transport = new FakeZfsTransport({ keyType: 'ssh-rsa', fingerprint: 'SHA256:rsa' });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'host_key_changed', fingerprint: 'SHA256:rsa' });
  });

  test('reports a node whose dispatcher finds no zpool_influxdb', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influxExit: DISPATCH_EXIT_MISSING });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'influxdb_missing', fingerprint: null });
  });

  test('times out a zpool_influxdb that never answers on the verify step', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influx: () => null });
    const timer = new ManualTimer();
    const result = verifyNode(transport, target, 'SHA256:node-key', timer.timer);
    await waitForCondition(() => timer.count === 1);
    timer.fireAll();
    expect(await result).toEqual({ ok: false, failure: 'timeout', fingerprint: null });
    expect(transport.sessions[0].closed).toBe(true);
  });

  test('accepts a node with no pools, where zpool_influxdb prints nothing', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: EMPTY_STATUS, stderr: '' }, influx: () => '' });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: true, pools: [] });
  });

  test('accepts a walk that stopped after printing a pool, and refuses one that printed none', async () => {
    const stopped = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influx: () => ({ code: 1, stdout: TANK_LINE, stderr: '' }) });
    expect(await verifyNode(stopped, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: true, pools: ['tank'] });
    const empty = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influx: () => '' });
    expect(await verifyNode(empty, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'error', fingerprint: null });
  });

  test('reports output past the cap as a failed read', async () => {
    const transport = new FakeZfsTransport({ status: { code: 0, stdout: TANK, stderr: '' }, influx: () => 'x'.repeat(MAX_EXEC_OUTPUT_BYTES + 1) });
    expect(await verifyNode(transport, target, 'SHA256:node-key', immediateTimer)).toEqual({ ok: false, failure: 'error', fingerprint: null });
  });
});
