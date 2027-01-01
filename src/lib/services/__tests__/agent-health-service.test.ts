import { afterEach, beforeEach, describe, it, expect, mock, spyOn } from 'bun:test';
import { checkAgentHealth, hostAnswers } from '../agent-health-service';

// Use dependency injection (fetchFn parameter) instead of global fetch mock
// per AGENTS.md#mock-scope: avoid globalThis mocks, use narrow-scope DI instead.

const healthBody = JSON.stringify({ status: 'healthy' });

const UNHEALTHY_ERROR = 'Agent reported itself unhealthy';
const MISSING_STATUS_ERROR = 'Agent /health response missing expected status field';

function answering(body: string, status: number): typeof fetch {
  return mock(() => Promise.resolve(new Response(body, { status }))) as unknown as typeof fetch;
}

function infoBody(agentVersion = '0.1.0', dockerVersion = '24.0.7'): string {
  return JSON.stringify({
    status: 'healthy',
    agentVersion,
    capabilities: {
      docker: { available: true, version: dockerVersion, apiVersion: '1.43' },
      zfs: { available: false },
    },
  });
}

describe('agent-health-service', () => {
  describe('checkAgentHealth', () => {
    it('reports awaiting-enrollment when the agent answers on plain HTTP but no pin matches the https URL', async () => {
      const calls: string[] = [];
      const fetchFn = mock(async (url: string) => {
        calls.push(url);
        return new Response(healthBody, { status: 200 });
      }) as unknown as typeof fetch;

      // agentFetch refuses an https URL with no pin before touching fetchFn, so the
      // only call the probe makes is the plain-HTTP sibling.
      const result = await checkAgentHealth('https://agent:9090', undefined, fetchFn, undefined, null);

      expect(calls).toEqual(['http://agent:9090/health']);
      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.reason).toBe('awaiting-enrollment');
        expect(result.error).toBe(
          'The agent is serving plain HTTP awaiting TLS enrollment, so the manager cannot verify it over https. Open the Hosts page and run Rotate TLS on this host to enroll a replacement certificate.',
        );
      }
    });

    it('stays offline when no pin matches and nothing answers on plain HTTP', async () => {
      const fetchFn = mock(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('https://agent:9090', undefined, fetchFn, undefined, null);

      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.reason).toBe('offline');
        expect(result.error).toContain('No pinned TLS certificate');
        expect(result.pinMissing).toBe(true);
      }
    });

    describe('when the port does not speak TLS and the manager holds a pin', () => {
      const plainServer = (body: string) => mock((url: string) =>
        url.startsWith('https:')
          ? Promise.reject(Object.assign(new TypeError('handshake failed'), { code: 'EPROTO' }))
          : Promise.resolve(new Response(body)),
      ) as unknown as typeof fetch;

      it('reports awaiting-enrollment when an agent answers on plain HTTP', async () => {
        const result = await checkAgentHealth('https://agent:9090', undefined, plainServer(healthBody), undefined, 'PINNED');
        expect(result).toMatchObject({ healthy: false, reason: 'awaiting-enrollment' });
      });

      it('stays offline, without calling the pin missing, when something else answers', async () => {
        const result = await checkAgentHealth('https://agent:9090', undefined, plainServer('hello'), undefined, 'PINNED');
        expect(result).toEqual({ healthy: false, reason: 'offline', error: 'handshake failed' });
      });
    });

    it('returns healthy result when agent responds with 200', async () => {
      const fetchFn = mock(async () =>
        new Response(healthBody, { status: 200 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(true);
      if (result.healthy) {
        expect(result.version).toBeUndefined();
        expect(result.dockerVersion).toBeUndefined();
      }
    });

    it('returns unhealthy result when agent responds with non-200', async () => {
      const fetchFn = mock(async () =>
        new Response('Internal Server Error', { status: 500 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.error).toContain('500');
        expect(result.reason).toBe('unreachable');
      }
    });

    it('reports an agent that answers 503 unhealthy as agent-unhealthy, not as a wrong URL', async () => {
      const fetchFn = mock(() =>
        Promise.resolve(new Response(JSON.stringify({ status: 'unhealthy' }), { status: 503 }))
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result).toEqual({ healthy: false, reason: 'agent-unhealthy', error: UNHEALTHY_ERROR });
    });

    it('keeps a 503 without the agent body, and a non-503 error with it, as unreachable', async () => {
      const proxy503 = mock(() => Promise.resolve(new Response('Service Unavailable', { status: 503 }))) as unknown as typeof fetch;
      const unhealthy500 = mock(() =>
        Promise.resolve(new Response(JSON.stringify({ status: 'unhealthy' }), { status: 500 }))
      ) as unknown as typeof fetch;

      const first = await checkAgentHealth('http://agent:9090', undefined, proxy503);
      const second = await checkAgentHealth('http://agent:9090', undefined, unhealthy500);

      expect(first).toMatchObject({ healthy: false, reason: 'unreachable' });
      expect(second).toMatchObject({ healthy: false, reason: 'unreachable' });
    });

    it('treats a 503 body far larger than the agent sends as unreachable without reading it all', async () => {
      const big = JSON.stringify({ status: 'unhealthy', pad: 'x'.repeat(64 * 1024) });
      const fetchFn = mock(() => Promise.resolve(new Response(big, { status: 503 }))) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result).toMatchObject({ healthy: false, reason: 'unreachable' });
    });

    it('reports a pinned certificate that fails verification as certificate-rejected', async () => {
      const fetchFn = mock(() =>
        Promise.reject(Object.assign(new TypeError('self signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }))
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('https://agent:9090', undefined, fetchFn, undefined, 'PINNED-PEM');

      expect(result).toEqual({ healthy: false, reason: 'certificate-rejected', error: 'self signed certificate' });
    });

    it('returns unhealthy result when fetch throws (network error)', async () => {
      const fetchFn = mock(async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) {
        expect(result.error).toContain('ECONNREFUSED');
        expect(result.reason).toBe('offline');
      }
    });

    it('calls the correct URL with /health path', async () => {
      let calledUrl = '';
      const fetchFn = mock(async (input: string | URL | Request) => {
        calledUrl = typeof input === 'string' ? input : input.toString();
        return new Response(healthBody, { status: 200 });
      }) as unknown as typeof fetch;

      await checkAgentHealth('http://agent:9090', undefined, fetchFn);
      expect(calledUrl).toBe('http://agent:9090/health');
    });

    it('uses a timeout via AbortSignal', async () => {
      const fetchFn = mock(async (_input: string | URL | Request, init?: RequestInit) => {
        expect(init?.signal).toBeDefined();
        return new Response(healthBody, { status: 200 });
      }) as unknown as typeof fetch;

      await checkAgentHealth('http://agent:9090', undefined, fetchFn);
    });

    it('returns unhealthy on timeout (TimeoutError from AbortSignal.timeout)', async () => {
      const fetchFn = mock(async () => {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.error).toContain('timed out');
    });

    it('returns unhealthy on manual abort (AbortError)', async () => {
      const fetchFn = mock(async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.error).toContain('timed out');
    });

    it('returns unhealthy when agent returns 200 with non-JSON body', async () => {
      const fetchFn = mock(async () =>
        new Response('not valid json', { status: 200 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.error).toContain('non-JSON response');
    });

    it('returns unhealthy when /health body is JSON but missing status field', async () => {
      const fetchFn = mock(async () =>
        new Response(JSON.stringify({ ok: true }), { status: 200 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.error).toContain('status');
    });

    it('returns unhealthy when agent URL returns a redirect (3xx)', async () => {
      const fetchFn = mock(async () =>
        new Response(null, { status: 301, headers: { Location: 'http://169.254.169.254/metadata' } })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn);

      expect(result.healthy).toBe(false);
      if (!result.healthy) expect(result.error).toContain('redirect');
    });

    it('passes redirect: manual to fetch', async () => {
      let capturedInit: RequestInit | undefined;
      const fetchFn = mock(async (_input: string | URL | Request, init?: RequestInit) => {
        capturedInit = init;
        return new Response(healthBody, { status: 200 });
      }) as unknown as typeof fetch;

      await checkAgentHealth('http://agent:9090', undefined, fetchFn);
      expect(capturedInit?.redirect).toBe('manual');
    });
  });

  describe('hostAnswers', () => {
    const URL = 'https://agent:9090';
    const PIN = 'pinned certificate';

    function failingWith(code: string): typeof fetch {
      return mock(() => Promise.reject(Object.assign(new Error('fetch failed'), { code }))) as unknown as typeof fetch;
    }

    it.each([
      ['a healthy agent', healthBody, 200],
      ['an agent that cannot reach Docker', JSON.stringify({ status: 'unhealthy' }), 503],
      ['a proxy error page', '<h1>Bad gateway</h1>', 502],
      ['a redirect', '', 302],
    ])('counts %s as an answer', async (_name, body, status) => {
      expect(await hostAnswers(URL, PIN, answering(body, status))).toBe(true);
    });

    it.each(['DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'EPROTO', 'ERR_SSL_WRONG_VERSION_NUMBER'])(
      'counts a server that fails TLS with %s as an answer',
      async (code) => {
        expect(await hostAnswers(URL, PIN, failingWith(code))).toBe(true);
      },
    );

    it('leaves a missing pinned certificate to the action, which names it', async () => {
      const fetchFn = answering(healthBody, 200);
      expect(await hostAnswers(URL, null, fetchFn)).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('does not call a host off whose setup was never finished', async () => {
      const fetchFn = answering(healthBody, 200);
      expect(await hostAnswers('', null, fetchFn)).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    describe('with a limit that the test ends', () => {
      let limit: AbortController;
      let timeoutSpy: ReturnType<typeof spyOn<typeof AbortSignal, 'timeout'>>;
      let sleepSpy: ReturnType<typeof spyOn<typeof globalThis, 'setTimeout'>>;

      beforeEach(() => {
        limit = new AbortController();
        timeoutSpy = spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
        sleepSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
          queueMicrotask(fn);
          return 0;
        }) as unknown as typeof setTimeout);
      });

      afterEach(() => {
        timeoutSpy.mockRestore();
        sleepSpy.mockRestore();
      });

      it.each(['ConnectionRefused', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH'])(
        'asks again after %s until the 5 seconds are over',
        async (code) => {
          let asked = 0;
          const fetchFn = mock(() => {
            asked++;
            if (asked === 4) limit.abort();
            return Promise.reject(Object.assign(new Error('fetch failed'), { code }));
          }) as unknown as typeof fetch;

          expect(await hostAnswers(URL, PIN, fetchFn)).toBe(false);
          expect(timeoutSpy.mock.calls).toEqual([[5000]]);
          expect(fetchFn).toHaveBeenCalledTimes(4);
        },
      );

      it('finds an agent that comes back from a restart in that time', async () => {
        let asked = 0;
        const fetchFn = mock(() => {
          asked++;
          return asked < 3
            ? Promise.reject(Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }))
            : Promise.resolve(new Response(healthBody));
        }) as unknown as typeof fetch;

        expect(await hostAnswers(URL, PIN, fetchFn)).toBe(true);
        expect(fetchFn).toHaveBeenCalledTimes(3);
      });

      it('gives up on a host that says nothing when the 5 seconds are over', async () => {
        const silent = mock((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('The operation timed out.', 'TimeoutError')));
        })) as unknown as typeof fetch;

        const answer = hostAnswers(URL, PIN, silent);
        limit.abort();

        expect(await answer).toBe(false);
        expect(silent).toHaveBeenCalledTimes(1);
      });
    });

    it('does not reuse an open connection', async () => {
      const fetchFn = answering(healthBody, 200);
      await hostAnswers(URL, PIN, fetchFn);
      expect(fetchFn).toHaveBeenCalledWith(`${URL}/health`, expect.objectContaining({ keepalive: false }));
    });
  });

  describe('/health body handling', () => {
    const notAnAgent = { healthy: false, reason: 'unreachable', error: MISSING_STATUS_ERROR } as const;

    it.each([
      ['healthy with fields this manager does not know', '{"status":"healthy","version":"9","extra":{}}', { healthy: true } as const],
      ['unhealthy', '{"status":"unhealthy"}', notAnAgent],
      ['a status this manager does not know', '{"status":"degraded"}', notAnAgent],
      ['null', 'null', notAnAgent],
    ])('reads a 200 body that is %s', async (_label, body, expected) => {
      expect(await checkAgentHealth('http://agent:9090', undefined, answering(body, 200))).toEqual(expected);
    });

    const unhealthy = { healthy: false, reason: 'agent-unhealthy', error: UNHEALTHY_ERROR } as const;
    const plain503 = { healthy: false, reason: 'unreachable', error: 'Agent returned status 503' } as const;

    it.each([
      ['unhealthy with fields this manager does not know', '{"status":"unhealthy","extra":1}', unhealthy],
      ['healthy', '{"status":"healthy"}', plain503],
      ['a status this manager does not know', '{"status":"degraded"}', plain503],
      ['null', 'null', plain503],
    ])('reads a 503 body that is %s', async (_label, body, expected) => {
      expect(await checkAgentHealth('http://agent:9090', undefined, answering(body, 503))).toEqual(expected);
    });

    it.each([
      ['healthy with fields this manager does not know', '{"status":"healthy","extra":1}', 'awaiting-enrollment'],
      ['a status this manager does not know', '{"status":"degraded"}', 'awaiting-enrollment'],
      ['a status that is not a string', '{"status":1}', 'offline'],
      ['null', 'null', 'offline'],
      ['not JSON', 'not json', 'offline'],
    ])('probes plain HTTP and reads a body that is %s', async (_label, body, reason) => {
      const result = await checkAgentHealth('https://agent:9090', undefined, answering(body, 200), undefined, null);

      expect(result).toMatchObject({ healthy: false, reason });
    });
  });

  describe('checkAgentHealth with getToken (authenticated /info)', () => {
    it('fetches version detail from /info with a bearer token', async () => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const fetchFn = mock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push({ url, init });
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response(infoBody('0.5.0', '27.1.1'), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) {
        expect(result.version).toBe('0.5.0');
        expect(result.dockerVersion).toBe('27.1.1');
      }
      expect(calls[1].url).toBe('http://agent:9090/info');
      const headers = calls[1].init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('Bearer jwt-123');
    });

    it('stays healthy without version when /info request fails, and logs the error', async () => {
      const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response('Unauthorized', { status: 401 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) expect(result.version).toBeUndefined();
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('401'));
      consoleSpy.mockRestore();
    });

    it('fails with the difference when the agent refuses the token because of its clock', async () => {
      const fetchFn = mock(async (url: string) =>
        url.endsWith('/health')
          ? new Response(healthBody)
          : new Response('Unauthorized', { status: 401, headers: { Date: new Date(Date.now() - 600_000).toUTCString() } }),
      ) as unknown as typeof fetch;

      expect(await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123'))
        .toEqual({ healthy: false, reason: 'clock-wrong', error: '10 minutes behind' });
    });

    it('stays healthy without version when getToken throws, and does not log', async () => {
      const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
      const fetchFn = mock(async () =>
        new Response(healthBody, { status: 200 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => {
        throw new Error('No agent keypair found for host x');
      });

      expect(result.healthy).toBe(true);
      if (result.healthy) expect(result.version).toBeUndefined();
      expect(consoleSpy).not.toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('stays healthy without version when /info returns non-JSON, and logs the error', async () => {
      const consoleSpy = spyOn(console, 'error').mockImplementation(() => {});
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response('not json', { status: 200 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) expect(result.version).toBeUndefined();
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });

    it('reports infoSupported false and logs at info level when /info 404s', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const infoSpy = spyOn(console, 'info').mockImplementation(() => {});
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) {
        expect(result.version).toBeUndefined();
        expect(result.infoSupported).toBe(false);
      }
      expect(errorSpy).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('no /info endpoint'));
      errorSpy.mockRestore();
      infoSpy.mockRestore();
    });

    it('reports infoSupported true when /info answers', async () => {
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response(infoBody(), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) expect(result.infoSupported).toBe(true);
    });

    it('surfaces the agent image reported by /info', async () => {
      const body = JSON.stringify({
        status: 'healthy',
        agentVersion: '0.1.0',
        agentImage: 'ghcr.io/jaredglaser/homelab-manager-agent:dev',
        agentImageTag: 'dev',
        agentSourceHash: 'f'.repeat(64),
        capabilities: { docker: { available: true }, zfs: { available: false } },
      });
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) {
        expect(result.agentImage).toBe('ghcr.io/jaredglaser/homelab-manager-agent:dev');
        expect(result.agentImageTag).toBe('dev');
        expect(result.agentSourceHash).toBe('f'.repeat(64));
      }
    });

    it('reports null image fields for an agent that predates image reporting', async () => {
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/health')) return new Response(healthBody, { status: 200 });
        return new Response(infoBody(), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(true);
      if (result.healthy) {
        expect(result.agentImage).toBeNull();
        expect(result.agentImageTag).toBeNull();
        expect(result.agentSourceHash).toBeNull();
        expect(result.infoSupported).toBe(true);
      }
    });

    async function readInfo(body: unknown) {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
      const fetchFn = mock(async (url: string) =>
        new Response(url.endsWith('/health') ? healthBody : JSON.stringify(body)),
      ) as unknown as typeof fetch;
      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');
      const logged = errorSpy.mock.calls.map(([line]) => String(line));
      errorSpy.mockRestore();
      return { result, logged };
    }

    // The body agent v0.3.0 sends.
    const V030_INFO = {
      status: 'healthy',
      agentVersion: '0.3.0',
      agentImage: 'ghcr.io/x/agent:0.3',
      agentImageTag: '0.3',
      agentImageDigest: null,
      capabilities: { docker: { available: true, version: '27.1.1', apiVersion: '1.46' }, zfs: { available: false } },
    };

    it('reads the reply of an agent on v0.3.0', async () => {
      expect(await readInfo(V030_INFO)).toEqual({
        result: {
          healthy: true,
          version: '0.3.0',
          dockerVersion: '27.1.1',
          agentImage: 'ghcr.io/x/agent:0.3',
          agentImageTag: '0.3',
          agentImageDigest: null,
          agentSourceHash: null,
          infoSupported: true,
        },
        logged: [],
      });
    });

    it.each([
      ['a version with a NUL', { agentVersion: '0.3\0.0' }, 'agentVersion: Contains a NUL character'],
      ['an image with a NUL', { agentImage: 'agent\0' }, 'agentImage: Contains a NUL character'],
      ['a tag that is not text', { agentImageTag: 42 }, 'agentImageTag: '],
      ['an empty version', { agentVersion: ' ' }, 'agentVersion: '],
      ['an image over 512 characters', { agentImage: 'x'.repeat(513) }, 'agentImage: '],
      ['a Docker version over 512 characters', { capabilities: { docker: { available: true, version: 'y'.repeat(513) } } }, 'capabilities.docker.version: '],
      ['no capabilities', { capabilities: undefined }, 'capabilities: '],
    ])('stays healthy, keeps nothing of a reply with %s, and logs the field', async (_label, changed, field) => {
      const { result, logged } = await readInfo({ ...V030_INFO, ...changed });

      expect(result).toEqual({ healthy: true });
      expect(logged).toHaveLength(1);
      expect(logged[0]).toStartWith(`[agent-health] Could not read the /info reply from http://agent:9090: ${field}`);
    });

    it('trims a padded image and keeps the longest valid reference', async () => {
      const longest = `${'r'.repeat(255)}:${'t'.repeat(128)}@sha256:${'0'.repeat(64)}`;

      expect((await readInfo({ ...V030_INFO, agentImage: '  ghcr.io/x/agent:dev  ' })).result).toMatchObject({ agentImage: 'ghcr.io/x/agent:dev' });
      expect((await readInfo({ ...V030_INFO, agentImage: longest })).result).toMatchObject({ agentImage: longest });
    });

    it('leaves infoSupported undefined when getToken throws', async () => {
      const fetchFn = mock(async () =>
        new Response(healthBody, { status: 200 })
      ) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => {
        throw new Error('No agent keypair found for host x');
      });

      expect(result.healthy).toBe(true);
      if (result.healthy) expect(result.infoSupported).toBeUndefined();
    });

    it('does not call /info when /health already failed', async () => {
      const calls: string[] = [];
      const fetchFn = mock(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input.toString();
        calls.push(url);
        return new Response('down', { status: 503 });
      }) as unknown as typeof fetch;

      const result = await checkAgentHealth('http://agent:9090', undefined, fetchFn, async () => 'jwt-123');

      expect(result.healthy).toBe(false);
      expect(calls).toEqual(['http://agent:9090/health']);
    });
  });
});
