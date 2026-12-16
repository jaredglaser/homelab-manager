import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { Server, utils, type Connection, type ServerChannel } from 'ssh2';
import { generateEd25519KeyPair } from '@/lib/zfs/node-key';
import { ZFS_INFLUXDB_COMMAND, ZFS_STATUS_COMMAND } from '@/lib/zfs/node-setup-script';
import {
  LIVENESS_COMMAND,
  MAX_EXEC_OUTPUT_BYTES,
  ZfsSshError,
  classifyConnectError,
  createSsh2Transport,
  hostKeyFingerprint,
  hostKeyType,
  printableNodeText,
  type ZfsSshSession,
} from '../ssh-transport';
import { ManualTimer } from '@/lib/test/fake-zfs-ssh';
import { waitForCondition } from '@/lib/test/wait-for-condition';

const ed25519 = () => {
  const pair = generateEd25519KeyPair();
  return { private: pair.privateKey, public: pair.publicKey };
};
const hostKey = ed25519();
const clientKey = ed25519();
const strangerKey = ed25519();
const rsaHostKey = utils.generateKeyPairSync('rsa', { bits: 2048 });
const allowed = utils.parseKey(clientKey.public);
if (allowed instanceof Error) throw allowed;
const parsedHost = utils.parseKey(hostKey.private);
if (parsedHost instanceof Error) throw parsedHost;
const HOST_FINGERPRINT = `SHA256:${createHash('sha256').update(parsedHost.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;

let server: Server;
let port: number;
const openChannels = new Set<ServerChannel>();
let authAttempts = 0;
let stallSessions = false;
let dropOnLiveness = false;
let hangsStarted = 0;
let sessionRequests: 'accept' | 'stall' | 'refuse' | 'drop' = 'accept';

function handleExec(command: string, channel: ServerChannel, connection: Connection): void {
  openChannels.add(channel);
  channel.on('close', () => openChannels.delete(channel));
  if (command === ZFS_STATUS_COMMAND || command === ZFS_INFLUXDB_COMMAND) {
    channel.write(command === ZFS_STATUS_COMMAND ? '{"pools":{}}' : 'sample\n');
    channel.exit(0);
    channel.end();
    return;
  }
  if (command === 'hang') {
    hangsStarted++;
    return;
  }
  if (command === 'flood') {
    const block = 'y'.repeat(64 * 1024);
    const pump = () => {
      while (channel.writable && channel.write(block)) {
        if (!openChannels.has(channel)) return;
      }
      if (openChannels.has(channel)) channel.once('drain', pump);
    };
    pump();
    return;
  }
  if (command === 'flood-multibyte') {
    channel.write('\u20ac'.repeat(Math.ceil(MAX_EXEC_OUTPUT_BYTES / 3) + 1));
    channel.exit(0);
    channel.end();
    return;
  }
  if (command === 'killed') {
    channel.write('partial');
    channel.exit('KILL');
    channel.end();
    return;
  }
  if (command === 'exit-then-drop') {
    channel.write('partial');
    channel.exit(3);
    connection.end();
    return;
  }
  if (command === 'drop' || (command === LIVENESS_COMMAND && dropOnLiveness)) {
    connection.end();
    return;
  }
  if (command === LIVENESS_COMMAND) {
    channel.stderr.write('This key may only run the homelab-manager ZFS reads.\n');
    channel.exit(126);
    channel.end();
    return;
  }
  channel.stderr.write('refused\n');
  channel.exit(126);
  channel.end();
}

beforeAll(async () => {
  server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      authAttempts++;
      if (ctx.method !== 'publickey') return ctx.reject(['publickey']);
      const offered = ctx.key.data;
      const expected = allowed.getPublicSSH();
      if (ctx.key.algo !== allowed.type || offered.length !== expected.length || !timingSafeEqual(offered, expected)) return ctx.reject(['publickey']);
      if (ctx.signature && ctx.blob) {
        // ssh2 returns an Error here when verification throws, despite its boolean type, and an Error is truthy.
        const verified: unknown = allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo);
        if (verified !== true) return ctx.reject(['publickey']);
      }
      ctx.accept();
    });
    client.on('ready', () => {
      client.on('session', (accept, reject) => {
        if (stallSessions || sessionRequests === 'stall') return;
        if (sessionRequests === 'refuse') return reject();
        if (sessionRequests === 'drop') return client.end();
        accept().on('exec', (acceptExec, _reject, info) => handleExec(info.command, acceptExec(), client));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

const transport = createSsh2Transport();
const target = () => ({ host: '127.0.0.1', port, username: 'hlm', privateKey: clientKey.private });
const trustPinned = { acceptHostKey: (fingerprint: string) => fingerprint === HOST_FINGERPRINT, timeoutMs: 1500 };

async function failure(promise: Promise<unknown>): Promise<ZfsSshError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ZfsSshError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

describe('ssh2 transport', () => {
  test('prints the fingerprint the way ssh-keygen -l does', () => {
    expect(hostKeyFingerprint(parsedHost.getPublicSSH())).toBe(HOST_FINGERPRINT);
  });

  test('reports the presented host key and does not log in when it is not accepted', async () => {
    authAttempts = 0;
    const error = await failure(transport.connect(target(), { acceptHostKey: () => false, timeoutMs: 1500 }));
    expect(error.kind).toBe('host_key');
    expect(error.fingerprint).toBe(HOST_FINGERPRINT);
    expect(authAttempts).toBe(0);
  });

  test('runs both reads and returns their output and exit status', async () => {
    const session = await transport.connect(target(), trustPinned);
    expect(await session.exec(ZFS_STATUS_COMMAND, 1000)).toEqual({ code: 0, stdout: '{"pools":{}}', stderr: '' });
    expect(await session.exec(ZFS_INFLUXDB_COMMAND, null)).toEqual({ code: 0, stdout: 'sample\n', stderr: '' });
    expect(await session.exec('id', 1000)).toEqual({ code: 126, stdout: '', stderr: 'refused\n' });
    session.close();
  });

  test('times out a command that never finishes and ends the session, so hung channels cannot pile up on it', async () => {
    const timer = new ManualTimer();
    const session = await createSsh2Transport(timer.timer).connect(target(), trustPinned);
    const closed = new Promise<void>((resolve) => session.onClose(resolve));
    const hung = failure(session.exec('hang', 10_000));
    await waitForCondition(() => timer.count === 1);
    timer.fireAll();
    expect((await hung).kind).toBe('timeout');
    await closed;
  });

  test('fails the other commands on a session that a timeout ends, instead of answering them with no output', async () => {
    const timer = new ManualTimer();
    const session = await createSsh2Transport(timer.timer).connect(target(), trustPinned);
    const started = hangsStarted;
    const waiting = failure(session.exec('hang', null));
    const hung = failure(session.exec('hang', 10_000));
    await waitForCondition(() => timer.count === 1 && hangsStarted === started + 2);
    timer.fireAll();
    expect((await hung).kind).toBe('timeout');
    const other = await waiting;
    expect({ kind: other.kind, message: other.message }).toEqual({ kind: 'unreachable', message: 'The SSH connection closed before hang finished' });
  });

  test('fails a running command when the node drops the connection', async () => {
    const session = await transport.connect(target(), trustPinned);
    expect((await failure(session.exec('drop', null))).kind).toBe('unreachable');
  });

  test('answers a command killed by a signal with no exit status while the session stays up', async () => {
    const session = await transport.connect(target(), trustPinned);
    expect(await session.exec('killed', null)).toEqual({ code: null, stdout: 'partial', stderr: '' });
    session.close();
  });

  test('keeps the exit status of a command that finished just before the connection dropped', async () => {
    const session = await transport.connect(target(), trustPinned);
    expect(await session.exec('exit-then-drop', null)).toEqual({ code: 3, stdout: 'partial', stderr: '' });
  });

  test.each([
    ['refuses to open its channel', 'refuse', 'error'],
    ['drops the connection while its channel opens', 'drop', 'unreachable'],
  ] as const)('fails a command when the node %s', async (_label, mode, kind) => {
    const session = await transport.connect(target(), trustPinned);
    sessionRequests = mode;
    try {
      expect((await failure(session.exec(ZFS_STATUS_COMMAND, null))).kind).toBe(kind);
    } finally {
      sessionRequests = 'accept';
      session.close();
    }
  });

  test('fails a running command when the caller closes the session', async () => {
    const session = await transport.connect(target(), trustPinned);
    const started = hangsStarted;
    const running = failure(session.exec('hang', null));
    await waitForCondition(() => hangsStarted === started + 1);
    session.close();
    expect((await running).kind).toBe('unreachable');
  });

  test('waits for a command with no timeout', async () => {
    const timer = new ManualTimer();
    const session = await createSsh2Transport(timer.timer).connect(target(), trustPinned);
    let settled = false;
    const running = failure(session.exec('hang', null)).finally(() => {
      settled = true;
    });
    expect(await session.isResponsive(5000)).toBe(true);
    expect(timer.count).toBe(0);
    expect(settled).toBe(false);
    session.close();
    expect((await running).kind).toBe('unreachable');
  });

  test('times out a command whose channel never opens', async () => {
    const timer = new ManualTimer();
    const session = await createSsh2Transport(timer.timer).connect(target(), trustPinned);
    stallSessions = true;
    try {
      const stalled = failure(session.exec(ZFS_STATUS_COMMAND, 10_000));
      await waitForCondition(() => timer.count === 1);
      timer.fireAll();
      expect((await stalled).kind).toBe('timeout');
    } finally {
      stallSessions = false;
    }
  });

  test('refuses to run a command once the session is closed', async () => {
    const session = await transport.connect(target(), trustPinned);
    const closed = new Promise<void>((resolve) => session.onClose(resolve));
    session.close();
    await closed;
    const error = await failure(session.exec(ZFS_STATUS_COMMAND, 1000));
    expect(error.kind).toBe('unreachable');
  });

  test('stops reading a command that prints past the output cap', async () => {
    const session = await transport.connect(target(), trustPinned);
    const error = await failure(session.exec('flood', null));
    expect(error.kind).toBe('error');
    expect(error.message).toContain(`more than ${MAX_EXEC_OUTPUT_BYTES} bytes`);
    session.close();
  });

  test('counts the output cap in bytes, not characters', async () => {
    const session = await transport.connect(target(), trustPinned);
    const error = await failure(session.exec('flood-multibyte', null));
    expect(error.message).toContain(`more than ${MAX_EXEC_OUTPUT_BYTES} bytes`);
    session.close();
  });

  test('answers the liveness check on a live session, and not on a closed one', async () => {
    const timer = new ManualTimer();
    const session = await createSsh2Transport(timer.timer).connect(target(), trustPinned);
    expect(await session.isResponsive(5000)).toBe(true);
    const closed = new Promise<void>((resolve) => session.onClose(resolve));
    session.close();
    await closed;
    const answer = session.isResponsive(5000);
    if (timer.count > 0) timer.fireAll();
    expect(await answer).toBe(false);
  });

  test('does not read a connection that drops during the liveness check as alive', async () => {
    const session = await transport.connect(target(), trustPinned);
    dropOnLiveness = true;
    try {
      expect(await session.isResponsive(5000)).toBe(false);
    } finally {
      dropOnLiveness = false;
    }
  });

  test('gives up on a node that accepts the connection but never speaks SSH', async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => sockets.add(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', () => resolve()));
    try {
      const error = await failure(transport.connect({ ...target(), port: (silent.address() as AddressInfo).port }, { ...trustPinned, timeoutMs: 200 }));
      expect(error.kind).toBe('unreachable');
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    }
  });

  test('strips terminal escapes, control characters and invisible or bidi format characters from node text', () => {
    expect(printableNodeText('a\u001b[31mred\u001b[0m\r\nb\u0007', 100)).toBe('ared??b?');
    expect(printableNodeText('x'.repeat(10), 4)).toBe('xxxx');
    expect(printableNodeText('a\u2028b\u2029c\u202ed\u2066e\u200bf\ufeffg\u00adh')).toBe('a?b?c?d?e?f?g?h');
    expect(printableNodeText('pool \u00e9 \u{1f600}')).toBe('pool \u00e9 \u{1f600}');
  });

  test('cleans every error message built from node or network text', () => {
    const error = new ZfsSshError('error', 'Remote said: \u001b[2Jfake\nERROR forged line\u2028more');
    expect(error.message).toBe('Remote said: fake?ERROR forged line?more');
  });

  test('tells the caller when the connection drops', async () => {
    const session: ZfsSshSession = await transport.connect(target(), trustPinned);
    const dropped = new Promise<void>((resolve) => session.onClose(resolve));
    session.close();
    await dropped;
    const lateListener = new Promise<void>((resolve) => session.onClose(resolve));
    await lateListener;
  });

  test('reports a key the node refuses', async () => {
    const error = await failure(transport.connect({ ...target(), privateKey: strangerKey.private }, trustPinned));
    expect(error.kind).toBe('key_refused');
  });

  test('reports a node that refuses the connection as unreachable', async () => {
    const closed = new Server({ hostKeys: [hostKey.private] }, () => {});
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const error = await failure(transport.connect({ ...target(), port: closedPort }, trustPinned));
    expect(error.kind).toBe('unreachable');
  });

  test('refuses a node that offers no ed25519 host key, with the key it did offer, and never accepts that key', async () => {
    const rsaOnly = new Server({ hostKeys: [rsaHostKey.private] }, (client) => {
      client.on('error', () => {});
    });
    await new Promise<void>((resolve) => rsaOnly.listen(0, '127.0.0.1', () => resolve()));
    const rsaParsed = utils.parseKey(rsaHostKey.private);
    if (rsaParsed instanceof Error) throw rsaParsed;
    try {
      let asked = 0;
      const error = await failure(transport.connect({ ...target(), port: (rsaOnly.address() as AddressInfo).port }, {
        acceptHostKey: () => {
          asked++;
          return true;
        },
        timeoutMs: 1500,
      }));
      expect(error.kind).toBe('no_ed25519_key');
      expect(error.fingerprint).toBe(hostKeyFingerprint(rsaParsed.getPublicSSH()));
      expect(asked).toBe(0);
    } finally {
      rsaOnly.close();
    }
  });

  test('reports any other handshake mismatch as a generic failure, not as a missing ed25519 key', async () => {
    const cbcOnly = new Server({ hostKeys: [hostKey.private], algorithms: { cipher: ['aes128-cbc'] } }, (client) => {
      client.on('error', () => {});
    });
    await new Promise<void>((resolve) => cbcOnly.listen(0, '127.0.0.1', () => resolve()));
    try {
      const error = await failure(transport.connect({ ...target(), port: (cbcOnly.address() as AddressInfo).port }, trustPinned));
      expect(error.kind).toBe('error');
    } finally {
      cbcOnly.close();
    }
  });

  test('reads the key type from a host key blob', () => {
    expect(hostKeyType(parsedHost.getPublicSSH())).toBe('ssh-ed25519');
    expect(hostKeyType(Buffer.from([0, 0, 0]))).toBeNull();
    expect(hostKeyType(Buffer.from([0, 0, 1, 0, 1]))).toBeNull();
  });

  test('does not connect when already cancelled, and stops when cancelled mid-handshake', async () => {
    const aborted = new AbortController();
    aborted.abort();
    expect((await failure(transport.connect(target(), { ...trustPinned, signal: aborted.signal }))).kind).toBe('error');

    const controller = new AbortController();
    const pending = transport.connect(target(), {
      acceptHostKey: () => {
        controller.abort();
        return true;
      },
      timeoutMs: 1500,
      signal: controller.signal,
    });
    expect((await failure(pending)).message).toBe('Connection cancelled');
  });

  test('classifies connection errors by level and code', () => {
    expect(classifyConnectError({ level: 'client-authentication' })).toBe('key_refused');
    expect(classifyConnectError({ level: 'client-timeout' })).toBe('unreachable');
    expect(classifyConnectError({ code: 'ENOTFOUND' })).toBe('unreachable');
    expect(classifyConnectError({ code: 'EHOSTUNREACH' })).toBe('unreachable');
    expect(classifyConnectError(new Error('protocol'))).toBe('error');
    expect(classifyConnectError(Object.assign(new Error('Handshake failed: no matching host key format'), { level: 'handshake' }))).toBe('error');
  });
});
