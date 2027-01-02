import { describe, it, expect, mock, spyOn } from 'bun:test';
import { AgentSseStreamError, connectAgentSseStream } from '@/worker/collectors/agent-sse-stream';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Build a ReadableStream that emits SSE-formatted `data:` frames, then closes. */
function createMockSSEStream(events: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
}

async function collect(gen: AsyncGenerator<unknown, void, void>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const frame of gen) out.push(frame);
  return out;
}

describe('connectAgentSseStream', () => {
  it('sends the bearer token from the signer and joins the path onto the agent URL', async () => {
    const fetchFn: FetchFn = mock(async () =>
      new Response(createMockSSEStream([]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await connectAgentSseStream({
      agentUrl: 'http://192.168.1.10:9090',
      path: '/stats/stream',
      signer: async () => 'test-token',
      signal: new AbortController().signal,
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const mockFn = fetchFn as unknown as { mock: { calls: unknown[][] } };
    const [url, init] = mockFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://192.168.1.10:9090/stats/stream');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer test-token');
    expect(init.redirect).toBe('manual');
  });

  it('reaches an agent saved as localhost at the name in WORKER_LOCALHOST_AGENT', async () => {
    const savedEnv = process.env.WORKER_LOCALHOST_AGENT;
    process.env.WORKER_LOCALHOST_AGENT = 'hlm-agent';
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(createMockSSEStream([])));
    try {
      await connectAgentSseStream({
        agentUrl: 'https://localhost:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        caCertPem: 'PINNED',
      });
      expect(fetchSpy.mock.calls[0]).toMatchObject([
        'https://hlm-agent:9090/stats/stream',
        { tls: { ca: 'PINNED', rejectUnauthorized: true, serverName: 'localhost' } },
      ]);
    } finally {
      fetchSpy.mockRestore();
      if (savedEnv === undefined) delete process.env.WORKER_LOCALHOST_AGENT;
      else process.env.WORKER_LOCALHOST_AGENT = savedEnv;
    }
  });

  it('normalizes a trailing slash on the agent URL via URL join', async () => {
    const fetchFn: FetchFn = mock(async () =>
      new Response(createMockSSEStream([]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await connectAgentSseStream({
      agentUrl: 'http://192.168.1.10:9090/',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    const mockFn = fetchFn as unknown as { mock: { calls: unknown[][] } };
    const [url] = mockFn.mock.calls[0] as [string];
    expect(url).toBe('http://192.168.1.10:9090/stats/stream');
  });

  it('falls back to naive concatenation when the agent URL fails to parse', async () => {
    const fetchFn: FetchFn = mock(async () =>
      new Response(createMockSSEStream([]), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    await connectAgentSseStream({
      agentUrl: 'not-a-valid-url',
      path: '/containers/events',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    const mockFn = fetchFn as unknown as { mock: { calls: unknown[][] } };
    const [url] = mockFn.mock.calls[0] as [string];
    expect(url).toBe('not-a-valid-url/containers/events');
  });

  it('throws AgentSseStreamError on a non-ok response', async () => {
    const fetchFn: FetchFn = mock(async () => new Response('Unauthorized', { status: 401 }));

    await expect(
      connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toThrow('Agent returned 401');
  });

  it('throws AgentSseStreamError with the status code attached', async () => {
    const fetchFn: FetchFn = mock(async () => new Response('Service Unavailable', { status: 503 }));

    try {
      await connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      });
      expect.unreachable('expected connectAgentSseStream to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AgentSseStreamError);
      expect((err as AgentSseStreamError).statusCode).toBe(503);
    }
  });

  it.each([
    ['a non-ok response', 503],
    ['a redirect', 302],
  ])('closes the response body when it refuses %s', async (_label, status) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const fetchFn: FetchFn = mock(async () => new Response(body, { status }));

    await expect(
      connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toBeInstanceOf(AgentSseStreamError);
    expect(cancelled).toBe(true);
  });

  it('throws AgentSseStreamError when the response has no body', async () => {
    const fetchFn: FetchFn = mock(async () => {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, 'body', { value: null });
      return response;
    });

    await expect(
      connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toThrow('Agent response has no body');
  });

  it('throws AgentSseStreamError when the agent URL returns an opaque redirect', async () => {
    const fetchFn: FetchFn = mock(async () => {
      const response = new Response(null, { status: 200 });
      Object.defineProperty(response, 'type', { value: 'opaqueredirect' });
      return response;
    });

    await expect(
      connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toThrow(/redirect/);
  });

  it('throws AgentSseStreamError when the agent URL returns a 3xx status', async () => {
    const fetchFn: FetchFn = mock(async () =>
      new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/metadata' } }),
    );

    await expect(
      connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      }),
    ).rejects.toThrow(/redirect/);
  });

  it('yields the parsed JSON body of each data: frame', async () => {
    const events = [{ foo: 1 }, { foo: 2 }];
    const fetchFn: FetchFn = mock(async () =>
      new Response(createMockSSEStream(events), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const gen = await connectAgentSseStream({
      agentUrl: 'http://host:9090',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    expect(await collect(gen)).toEqual(events);
  });

  it('reassembles a data: frame split across multiple chunks', async () => {
    const encoder = new TextEncoder();
    const part1 = `data: {"foo":"ba`;
    const part2 = `r"}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(part1));
        controller.enqueue(encoder.encode(part2));
        controller.close();
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const gen = await connectAgentSseStream({
      agentUrl: 'http://host:9090',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    expect(await collect(gen)).toEqual([{ foo: 'bar' }]);
  });

  it('tolerates heartbeat comment frames (bare `:` lines) interleaved with data frames', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`: heartbeat\n\n`));
        controller.enqueue(encoder.encode(`data: {"foo":1}\n\n`));
        controller.enqueue(encoder.encode(`: heartbeat\n\n`));
        controller.close();
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const gen = await connectAgentSseStream({
      agentUrl: 'http://host:9090',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    expect(await collect(gen)).toEqual([{ foo: 1 }]);
  });

  it('skips named SSE events (e.g. "event: containers") entirely', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: containers\ndata: {"ids":["abc123"]}\n\n`));
        controller.enqueue(encoder.encode(`data: {"foo":1}\n\n`));
        controller.close();
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const gen = await connectAgentSseStream({
      agentUrl: 'http://host:9090',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    expect(await collect(gen)).toEqual([{ foo: 1 }]);
  });

  it('drops malformed JSON frames and continues with the next valid one', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: {not valid json}\n\n`));
        controller.enqueue(encoder.encode(`data: {"foo":1}\n\n`));
        controller.close();
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const origError = console.error;
    console.error = () => {};
    try {
      const gen = await connectAgentSseStream({
        agentUrl: 'http://host:9090',
        path: '/stats/stream',
        signer: async () => 'tok',
        signal: new AbortController().signal,
        fetchFn,
      });

      expect(await collect(gen)).toEqual([{ foo: 1 }]);
    } finally {
      console.error = origError;
    }
  });

  it('closes the response body when the consumer stops reading early', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"n":1}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const stream = await connectAgentSseStream({
      agentUrl: 'http://192.168.1.10:9090',
      path: '/zfs/stats/stream',
      signer: async () => 'tok',
      signal: new AbortController().signal,
      fetchFn,
    });

    const consume = async () => {
      for await (const frame of stream) {
        throw new Error(`write failed for ${JSON.stringify(frame)}`);
      }
    };
    await expect(consume()).rejects.toThrow('write failed');
    expect(cancelled).toBe(true);
  });

  it('stops yielding once the abort signal fires', async () => {
    const encoder = new TextEncoder();
    const abortController = new AbortController();
    let pullCount = 0;
    // Gates are pre-created so releasing one is safe even before pull() awaits it.
    const gates = Array.from({ length: 5 }, () => {
      let release: () => void = () => {};
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    });
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        pullCount++;
        if (pullCount <= 5) {
          controller.enqueue(encoder.encode(`data: {"n":${pullCount}}\n\n`));
          await gates[pullCount - 1].promise;
        } else {
          controller.close();
        }
      },
    });
    const fetchFn: FetchFn = mock(async () =>
      new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );

    const gen = await connectAgentSseStream({
      agentUrl: 'http://host:9090',
      path: '/stats/stream',
      signer: async () => 'tok',
      signal: abortController.signal,
      fetchFn,
    });

    const results: unknown[] = [];
    for await (const item of gen) {
      results.push(item);
      // readFrames() checks signal.aborted before requesting the next chunk.
      if (results.length === 2) abortController.abort(new DOMException('Shutdown', 'AbortError'));
      gates[results.length - 1].release();
    }

    expect(results.length).toBeGreaterThan(0);
    expect(results.length).toBeLessThan(5);
  });
});
