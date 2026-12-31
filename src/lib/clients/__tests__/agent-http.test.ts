import { describe, it, expect, spyOn } from 'bun:test';
import { join } from 'node:path';
import { agentFetch, isCertificateRejectionError, isMissingPinError, isNoConnectionError, isTlsHandshakeError, openAgentWebSocket, readBoundedBodyResult, servesUnverifiableCert, toPlainHttpUrl, type AgentTlsContext, AgentTlsPinMissingError } from '../agent-http';

const PROBE_PATH = join(import.meta.dir, '../../test/agent-http-loopback-probe.ts');

describe('agentFetch', () => {
  it('pins the fixture cert against a live loopback TLS agent and rejects mismatches', async () => {
    const proc = Bun.spawn([process.execPath, '--no-env-file', PROBE_PATH], { env: { PATH: process.env.PATH }, stdout: 'pipe', stderr: 'pipe' });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    if (exitCode !== 0) throw new Error(`loopback probe failed: ${stderr}`);
    expect(exitCode).toBe(0);
  });

  it('passes the pinned cert as the fetch tls option', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}'));
    };
    const tls: AgentTlsContext = { caCertPem: 'PINNED' };
    await agentFetch('https://agent:9090/info', {}, tls, fakeFetch);
    expect(calls).toHaveLength(1);
    expect((calls[0].init as RequestInitWithTls).tls).toEqual({ ca: 'PINNED', rejectUnauthorized: true });
  });

  it('omits the tls option on the injected fetch for http urls', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}'));
    };
    await agentFetch('http://agent:9090/info', {}, { caCertPem: 'PINNED' }, fakeFetch);
    expect((calls[0].init as RequestInitWithTls).tls).toBeUndefined();
  });

  it('refuses to connect to an https url without a pinned cert', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}'));
    };
    await expect(agentFetch('https://agent:9090/info', {}, { caCertPem: null }, fakeFetch)).rejects.toThrow(
      'No pinned TLS certificate for this HTTPS agent URL, so the manager cannot verify the agent. '
      + 'See the agent TLS recovery steps in the self-hosting guide.',
    );
    expect(calls).toHaveLength(0);
  });

  it('treats a whitespace-only cert like an absent one on https', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}'));
    };
    await expect(agentFetch('https://agent:9090/info', {}, { caCertPem: '   ' }, fakeFetch)).rejects.toThrow(
      'No pinned TLS certificate for this HTTPS agent URL',
    );
    expect(calls).toHaveLength(0);
  });

  it('treats an unparseable url as non-https', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}'));
    };
    await agentFetch('not a url', {}, { caCertPem: 'PINNED' }, fakeFetch);
    expect((calls[0].init as RequestInitWithTls).tls).toBeUndefined();
  });
});

describe('openAgentWebSocket', () => {
  it('refuses a wss url without a pinned cert', () => {
    expect(() => openAgentWebSocket('wss://agent:9090/exec/x', {}, { caCertPem: null })).toThrow(
      'No pinned TLS certificate for this HTTPS agent URL, so the manager cannot verify the agent. '
      + 'See the agent TLS recovery steps in the self-hosting guide.',
    );
  });

  it('treats a whitespace-only cert like an absent one on wss', () => {
    expect(() => openAgentWebSocket('wss://agent:9090/exec/x', {}, { caCertPem: '   ' })).toThrow(
      'No pinned TLS certificate for this HTTPS agent URL',
    );
  });

  it('does not require a pinned cert on ws urls', () => {
    // Pins the invariant asymmetry with the wss refusal tests above: ws agent
    // URLs skip the cert requirement. The constructor is stubbed because
    // happy-dom's real one would dial ws:// and fire unhandled error events;
    // the Bun-specific header/tls arg shape is verified by the loopback probe,
    // not here.
    const original = globalThis.WebSocket;
    function WsStub() {}
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = WsStub;
    try {
      expect(() =>
        openAgentWebSocket('ws://agent:9090/exec/x', { headers: { Authorization: 'Bearer t' } }, { caCertPem: null }),
      ).not.toThrow();
      expect(() => openAgentWebSocket('ws://agent:9090/exec/x', {}, { caCertPem: null })).not.toThrow();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = original;
    }
  });
});

type RequestInitWithTls = RequestInit & { tls?: { ca: string; rejectUnauthorized: boolean } };

describe('toPlainHttpUrl', () => {
  it('swaps the scheme and keeps the host, port and IPv6 brackets', () => {
    expect(toPlainHttpUrl(new URL('https://myhost.lan:9090/'))).toBe('http://myhost.lan:9090');
    expect(toPlainHttpUrl(new URL('https://[::1]:9090'))).toBe('http://[::1]:9090');
  });
});

describe('isMissingPinError', () => {
  it('recognizes the seam refusal and nothing else', () => {
    const refusal = new AgentTlsPinMissingError();
    expect(isMissingPinError(refusal)).toBe(true);
    expect(refusal.code).toBe('pin_missing');
    expect(isMissingPinError(new Error('No pinned TLS certificate for this HTTPS agent URL'))).toBe(false);
    expect(isMissingPinError(new Error('ECONNREFUSED'))).toBe(false);
    expect(isMissingPinError('No pinned TLS certificate')).toBe(false);
  });
});

describe('the code of a failed fetch', () => {
  const underBun = (code: string) => Object.assign(new TypeError('x'), { code });
  const underNode = (code: string, syscall?: string) => new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code, syscall }) });

  it.each([
    ['CERT_HAS_EXPIRED', isCertificateRejectionError],
    ['EPROTO', isTlsHandshakeError],
    ['ECONNREFUSED', isNoConnectionError],
    ['ETIMEDOUT', isNoConnectionError],
  ])('reads %s off the error and off its cause', (code, check) => {
    expect(check(underBun(code))).toBe(true);
    expect(check(underNode(code))).toBe(true);
    expect(check(underNode('ECONNRESET'))).toBe(false);
  });

  it('knows the codes only Node gives', () => {
    expect(isTlsHandshakeError(underNode('ERR_SSL_WRONG_VERSION_NUMBER'))).toBe(true);
    expect(isNoConnectionError(underNode('UND_ERR_CONNECT_TIMEOUT'))).toBe(true);
  });

  it('tells a connect that timed out from an open connection that died', () => {
    expect(isNoConnectionError(underNode('ETIMEDOUT', 'connect'))).toBe(true);
    expect(isNoConnectionError(underNode('ETIMEDOUT', 'read'))).toBe(false);
    expect(isNoConnectionError(underNode('ETIMEDOUT', 'write'))).toBe(false);
  });
});

describe('servesUnverifiableCert', () => {
  it('asks once with certificate checks on, without the credentials in the URL', async () => {
    const calls: Array<{ url: string; init: unknown }> = [];
    const refuses = (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.reject(Object.assign(new TypeError('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }));
    };
    expect(await servesUnverifiableCert('https://user:secret@agent.lan:9090', refuses)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://agent.lan:9090/');
    expect(calls[0].init).toMatchObject({ redirect: 'manual', tls: { rejectUnauthorized: true } });
  });

  it('says no for an answer over a certificate that verifies, and for a failure that is not about a certificate', async () => {
    expect(await servesUnverifiableCert('https://agent.lan:9090', () => Promise.resolve(new Response()))).toBe(false);
    expect(await servesUnverifiableCert('https://agent.lan:9090', () => Promise.reject(Object.assign(new TypeError('x'), { code: 'ECONNRESET' })))).toBe(false);
  });
});

describe('isCertificateRejectionError', () => {
  it('reads a TLS verification refusal off the error code', () => {
    for (const code of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
      expect(isCertificateRejectionError(Object.assign(new TypeError('x'), { code }))).toBe(true);
    }
  });

  it('ignores a connection failure, a handshake failure, and a message that only mentions a certificate', () => {
    expect(isCertificateRejectionError(Object.assign(new TypeError('x'), { code: 'ECONNREFUSED' }))).toBe(false);
    expect(isCertificateRejectionError(Object.assign(new TypeError('x'), { code: 'EPROTO' }))).toBe(false);
    expect(isCertificateRejectionError(new Error('self signed certificate'))).toBe(false);
    expect(isCertificateRejectionError(null)).toBe(false);
    expect(isCertificateRejectionError('CERT_HAS_EXPIRED')).toBe(false);
  });
});

describe('readBoundedBodyResult', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  function silenceErrors() {
    return spyOn(console, 'error').mockImplementation(() => undefined);
  }

  it('reads a body that ends and reports no failure', async () => {
    expect(await readBoundedBodyResult(new Response('hello'), 100, 1000)).toEqual({ text: 'hello' });
  });

  it('stops at the byte cap without calling it a failure', async () => {
    expect((await readBoundedBodyResult(new Response('a'.repeat(50)), 10)).failure).toBeUndefined();
  });

  it('ends a body that is held open at the time bound, keeps what arrived, cancels the stream and logs it', async () => {
    let cancelled = false;
    const held = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encode('partial'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const errorSpy = silenceErrors();
    try {
      const result = await readBoundedBodyResult(new Response(held, { status: 502 }), 100, 20);

      expect(result).toEqual({ text: 'partial', failure: 'timeout' });
      expect(cancelled).toBe(true);
      expect(errorSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        '[agent-http] Reading the body of HTTP 502 from an agent URL timed out after 20 ms with 7 bytes read',
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('keeps what arrived when the stream errors, reports the error and logs it instead of swallowing it', async () => {
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error('connection reset'));
        else controller.enqueue(encode('partial'));
        sent = true;
      },
    });
    const errorSpy = silenceErrors();
    try {
      const result = await readBoundedBodyResult(new Response(broken, { status: 500 }), 100);

      expect(result).toEqual({ text: 'partial', failure: 'error' });
      expect(errorSpy.mock.calls.map((call) => String(call[0]))).toEqual([
        '[agent-http] Reading the body of HTTP 500 from an agent URL failed after 7 bytes: connection reset',
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
