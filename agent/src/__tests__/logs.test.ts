import { afterEach, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type Dockerode from 'dockerode';
import { _resetBroadcasterForTesting, subscribe } from '../lib/docker-events-broadcaster';
import { waitForCondition } from '../lib/test/wait-for-condition';
import {
  CONTAINER_REMOVED_MESSAGE,
  DRIVER_KEEPS_NO_LOGS_MESSAGE,
  PROXY_BLOCKS_LOGS_MESSAGE,
  handleLogStream,
} from '../routes/logs';

const CONTAINER_ID = 'abc123';

beforeAll(() => {
  console.error = mock(() => {});
});

afterEach(() => {
  _resetBroadcasterForTesting();
});

/** Build a Docker muxed frame: 8-byte header + payload. */
function buildMuxedFrame(streamType: number, payload: string): Buffer {
  const payloadBuf = Buffer.from(payload);
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payloadBuf.length, 4);
  return Buffer.concat([header, payloadBuf]);
}

function sseData(text: string, stream = 'stdout'): string {
  return `data: ${JSON.stringify({ stream, text })}`;
}

function sseError(frame: { error: string; gone?: true }): string {
  return `event: error\ndata: ${JSON.stringify(frame)}`;
}

/** A follow stream as Dockerode returns it: `destroy()` ends in `close` with no `end`. */
class FollowStream extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
    this.emit('close');
  }
  line(text: string): void {
    this.emit('data', Buffer.from(`${text}\n`));
  }
}

interface OpenOptions {
  tty?: boolean;
  backlog?: Buffer | Error;
  running?: boolean;
  startedAt?: string;
  inspectFailure?: unknown;
  /** What the request names the container by. Docker events always carry the full id. */
  openedAs?: string;
}

/** Opens a log stream on a fake Docker whose container state, follow streams and events feed the test drives. */
function openLogs(options: OpenOptions = {}) {
  const { tty = true, backlog = Buffer.alloc(0), running = true, startedAt = 'run-1', openedAs = CONTAINER_ID } = options;
  const state = { Running: running, StartedAt: startedAt };
  const follows: FollowStream[] = [];
  const sinces: number[] = [];
  const events = new FollowStream();
  let inspectFailure = options.inspectFailure;

  const container = {
    inspect: mock(() =>
      inspectFailure === undefined
        ? Promise.resolve({ Id: CONTAINER_ID, Name: '/web', Image: 'sha256:1', Config: { Tty: tty }, State: { ...state } })
        : Promise.reject(inspectFailure),
    ),
    logs: mock((opts: { follow: boolean; since?: number }) => {
      if (!opts.follow) return backlog instanceof Error ? Promise.reject(backlog) : Promise.resolve(backlog);
      const stream = new FollowStream();
      follows.push(stream);
      sinces.push(opts.since ?? Number.NaN);
      return Promise.resolve(stream);
    }),
  };
  const docker = {
    getContainer: mock(() => container),
    getEvents: mock(() => Promise.resolve(events)),
    listContainers: mock(() => Promise.resolve([])),
    getImage: mock(() => ({ inspect: () => Promise.resolve({ RepoDigests: [] }) })),
  };

  const abortController = new AbortController();
  const request = new Request(`http://localhost/logs/${openedAs}`, { signal: abortController.signal });
  const response = handleLogStream(docker as unknown as Dockerode, openedAs, request);

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let closed = false;
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      body += decoder.decode(value);
    }
    closed = true;
  })();

  const following = async (count: number): Promise<FollowStream> => {
    await waitForCondition(() => follows.length === count && follows[count - 1].listenerCount('data') > 0);
    return follows[count - 1];
  };

  return {
    response,
    container,
    docker,
    follows,
    sinces,
    events,
    body: () => body,
    /** Resolves with the `count`th follow stream once the route listens to it. */
    following,
    /** Resolves once the route waits on the Docker events feed for the next run. */
    waitingForNextRun: () => waitForCondition(() => events.listenerCount('data') > 0),
    setState: (next: Partial<typeof state>) => Object.assign(state, next),
    failInspect: (error: unknown) => {
      inspectFailure = error;
    },
    dockerEvent: (action: string) => {
      events.emit('data', Buffer.from(`${JSON.stringify({ Type: 'container', Action: action, Actor: { ID: CONTAINER_ID } })}\n`));
    },
    sent: (text: string) => waitForCondition(() => body.includes(text), { message: `never sent: ${text}` }),
    closed: () => waitForCondition(() => closed, { message: 'the SSE stream stayed open' }),
    isClosed: () => closed,
    abort: async () => {
      abortController.abort();
      await waitForCondition(() => closed);
    },
  };
}

describe('handleLogStream', () => {
  test('returns SSE response with correct headers', async () => {
    const logs = openLogs();

    expect(logs.response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(logs.response.headers.get('Cache-Control')).toBe('no-cache');
    expect(logs.response.headers.get('Connection')).toBe('keep-alive');
    expect(logs.response.status).toBe(200);
    await logs.abort();
  });

  describe('line parsing', () => {
    test('TTY mode: sends each non-empty line as stdout', async () => {
      const logs = openLogs({ backlog: Buffer.from('2026-03-29T12:00:00Z hello world\n\n2026-03-29T12:00:01Z foo bar\n') });
      await logs.following(1);
      await logs.abort();

      expect(logs.body().split('\n').filter((line) => line.startsWith('data: {"stream"'))).toEqual([
        sseData('2026-03-29T12:00:00Z hello world'),
        sseData('2026-03-29T12:00:01Z foo bar'),
      ]);
    });

    test('muxed mode: parses stdout and stderr frames', async () => {
      const logs = openLogs({
        tty: false,
        backlog: Buffer.concat([buildMuxedFrame(1, 'stdout line'), buildMuxedFrame(2, 'stderr line')]),
      });
      await logs.following(1);
      await logs.abort();

      expect(logs.body()).toContain(sseData('stdout line'));
      expect(logs.body()).toContain(sseData('stderr line', 'stderr'));
    });

    test('muxed mode: joins a frame split across live chunks', async () => {
      const logs = openLogs({ tty: false });
      const live = await logs.following(1);
      const frame = buildMuxedFrame(1, 'split across chunks');

      live.emit('data', frame.subarray(0, 12));
      live.emit('data', frame.subarray(12));

      await logs.sent(sseData('split across chunks'));
      await logs.abort();
    });
  });

  describe('backlog, then live', () => {
    test('sends the backlog, then backlog_done, then live lines', async () => {
      const logs = openLogs({ backlog: Buffer.from('history line\n') });
      const live = await logs.following(1);

      live.line('live line');
      await logs.sent(sseData('live line'));
      await logs.abort();

      const order = [sseData('history line'), 'event: backlog_done', sseData('live line')].map((part) => logs.body().indexOf(part));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect(logs.container.logs.mock.calls[0][0]).toMatchObject({ follow: false, tail: 200, timestamps: true });
    });

    test('follows from 1 ms after the last backlog line, since Docker would send that line again', async () => {
      const timestamp = '2026-03-29T12:30:45.123Z';
      const logs = openLogs({ tty: false, backlog: buildMuxedFrame(1, `${timestamp} some log line`) });
      await logs.following(1);
      await logs.abort();

      expect(logs.sinces[0]).toBeCloseTo((new Date(timestamp).getTime() + 1) / 1000, 3);
    });

    test.each([
      ['a short first token', 'short tok rest of line\n'],
      ['a long first token that is not a timestamp', 'abcdefghijklmnop rest of line\n'],
      ['no lines', ''],
    ])('follows from the time the stream opened when the backlog has %s', async (_, backlog) => {
      const before = Date.now() / 1000;
      const logs = openLogs({ backlog: Buffer.from(backlog) });
      await logs.following(1);
      await logs.abort();

      expect(logs.sinces[0]).toBeGreaterThanOrEqual(before);
      expect(logs.sinces[0]).toBeLessThanOrEqual(Date.now() / 1000);
    });
  });

  describe('across container runs', () => {
    test('keeps the stream open when the container stops and follows its next run from the last line sent', async () => {
      const logs = openLogs();
      const firstRun = await logs.following(1);
      firstRun.line('2026-03-29T12:00:05.250Z shutting down');
      logs.setState({ Running: false });
      firstRun.emit('end');
      await logs.waitingForNextRun();

      logs.setState({ Running: true, StartedAt: 'run-2' });
      logs.dockerEvent('start');
      const secondRun = await logs.following(2);
      secondRun.line('2026-03-29T12:00:06.000Z booted');
      await logs.sent(sseData('2026-03-29T12:00:06.000Z booted'));

      expect(logs.sinces[1]).toBeCloseTo((new Date('2026-03-29T12:00:05.250Z').getTime() + 1) / 1000, 3);
      expect(logs.body()).not.toContain('event: error');
      expect(logs.body()).not.toContain('event: stream_end');
      expect(logs.isClosed()).toBe(false);
      await logs.abort();
    });

    test('follows a run that started before it began to wait', async () => {
      const logs = openLogs();
      const firstRun = await logs.following(1);
      logs.setState({ StartedAt: 'run-2' });

      firstRun.emit('end');

      await logs.following(2);
      await logs.abort();
    });

    test('follows a container that was stopped when its logs were opened, once it starts', async () => {
      const logs = openLogs({ running: false, backlog: Buffer.from('last words\n') });
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();
      await logs.sent(sseData('last words'));

      logs.setState({ Running: true, StartedAt: 'run-2' });
      logs.dockerEvent('start');

      await logs.following(2);
      await logs.abort();
    });

    test('follows the next run of a container whose logs were opened by name', async () => {
      const logs = openLogs({ openedAs: 'web', running: false });
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();
      await waitForCondition(() => logs.container.inspect.mock.calls.length === 2);

      logs.setState({ Running: true, StartedAt: 'run-2' });
      logs.dockerEvent('start');

      await logs.following(2);
      await logs.abort();
    });

    test('follows each run once: a follow that ends while Docker still reports the same run waits for the next', async () => {
      const logs = openLogs();
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();
      const inspectsBefore = logs.container.inspect.mock.calls.length;

      logs.dockerEvent('die');
      await waitForCondition(() => logs.container.inspect.mock.calls.length >= inspectsBefore + 2);

      expect(logs.follows).toHaveLength(1);
      expect(logs.isClosed()).toBe(false);
      await logs.abort();
    });

    test('follows a run that had already ended when it was inspected', async () => {
      const logs = openLogs();
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();

      logs.setState({ Running: false, StartedAt: 'run-2' });
      logs.dockerEvent('die');

      await logs.following(2);
      await logs.abort();
    });

    test('follows a run that started while the Docker events feed was down', async () => {
      const realSetTimeout = globalThis.setTimeout;
      const logs = openLogs();
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();
      await waitForCondition(() => logs.container.inspect.mock.calls.length === 2);
      const reconnectNow = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout);

      try {
        logs.docker.getEvents.mockImplementationOnce(() => Promise.reject(new Error('connect ECONNREFUSED')));
        logs.events.emit('error', new Error('aborted'));
        await waitForCondition(() => logs.docker.getEvents.mock.calls.length === 2);
        logs.setState({ StartedAt: 'run-2' });

        await logs.following(2);
        expect(logs.docker.getEvents).toHaveBeenCalledTimes(3);
        expect(logs.body()).not.toContain('event: error');
      } finally {
        reconnectNow.mockRestore();
      }
      await logs.abort();
    });

    test('follows every run of a container that keeps restarting', async () => {
      const logs = openLogs();
      for (let run = 1; run <= 3; run++) {
        const follow = await logs.following(run);
        logs.setState({ Running: false });
        follow.emit('end');
        await logs.waitingForNextRun();
        logs.setState({ Running: true, StartedAt: `run-${run + 1}` });
        logs.dockerEvent('start');
      }

      await logs.following(4);
      expect(logs.follows).toHaveLength(4);
      await logs.abort();
    });

    test('pins the line a viewer sees when the container is removed', () => {
      expect(CONTAINER_REMOVED_MESSAGE).toBe('This container was removed, so its logs have ended.');
    });

    test('says the container was removed and closes when it is removed while stopped', async () => {
      const logs = openLogs({ backlog: Buffer.from('last words\n') });
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();

      logs.failInspect(new Error('(HTTP code 404) no such container'));
      logs.dockerEvent('destroy');

      await logs.closed();
      expect(logs.body()).toContain(sseData('last words'));
      expect(logs.body()).toContain(sseError({ error: CONTAINER_REMOVED_MESSAGE, gone: true }));
    });

    test('stops waiting and leaves the Docker events feed when the viewer leaves while the container is stopped', async () => {
      const logs = openLogs();
      (await logs.following(1)).emit('end');
      await logs.waitingForNextRun();

      await logs.abort();
      await waitForCondition(() => logs.events.destroyed);

      logs.setState({ Running: true, StartedAt: 'run-2' });
      logs.dockerEvent('start');
      expect(logs.follows).toHaveLength(1);
    });
  });

  describe('failures', () => {
    test('a follow error is reported and closes the stream', async () => {
      const logs = openLogs();
      (await logs.following(1)).emit('error', new Error('socket hang up'));

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: 'socket hang up' }));
    });

    test.each([
      ['an Error', new Error('container not found'), 'container not found'],
      ['a thrown string', 'string error', 'string error'],
    ])('an inspect failure with %s is reported and closes the stream', async (_, failure, message) => {
      const logs = openLogs({ inspectFailure: failure });

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: message }));
    });

    test.each(['404', '409'])('a container that is gone when its logs are opened (%s) is reported as not found', async (code) => {
      const logs = openLogs({ inspectFailure: new Error(`(HTTP code ${code}) no such container`) });

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: 'Container not found', gone: true }));
    });

    test('pins the lines a viewer sees when reading the logs is refused', () => {
      expect(PROXY_BLOCKS_LOGS_MESSAGE).toBe(
        'The Docker socket proxy on this host does not allow reading logs. Set ALLOW_LOGS=1 on the proxy, then open the logs again.',
      );
      expect(DRIVER_KEEPS_NO_LOGS_MESSAGE).toBe(
        'This container uses a logging driver that keeps no logs Docker can read. Change its logging driver to see logs here.',
      );
    });

    describe.each([
      [403, 'unexpected - <html><body><h1>403 Forbidden</h1></body></html>', PROXY_BLOCKS_LOGS_MESSAGE],
      [501, 'unexpected - configured logging driver does not support reading', DRIVER_KEEPS_NO_LOGS_MESSAGE],
    ])('the logs are refused with %i', (statusCode, answer, message) => {
      const refusal = Object.assign(new Error(`(HTTP code ${statusCode}) ${answer}`), { statusCode });

      test('to the backlog request: explained as an error no reconnect can fix, with the raw answer in the log', async () => {
        const logged = spyOn(console, 'error');
        logged.mockClear();
        const logs = openLogs({ backlog: refusal });

        await logs.closed();
        expect(logs.body()).toContain(sseError({ error: message, gone: true }));
        expect(logged.mock.calls.map(([, error]) => (error as Error).cause)).toEqual([refusal]);
      });

      test('to the follow request: explained the same way, after the lines already sent', async () => {
        const logs = openLogs();
        logs.container.logs.mockImplementation((opts: { follow: boolean }) =>
          opts.follow ? Promise.reject<FollowStream>(refusal) : Promise.resolve(Buffer.from('last words\n')),
        );

        await logs.closed();
        expect(logs.body()).toContain(sseData('last words'));
        expect(logs.body()).toContain(sseError({ error: message, gone: true }));
      });
    });

    test.each([[false], [true]])('a 403 from Docker itself is not blamed on the proxy and stays an error worth a retry (follow: %p)', async (refusedFollow) => {
      const refusal = Object.assign(new Error('(HTTP code 403) unexpected - authorization denied by plugin'), { statusCode: 403 });
      const logs = openLogs();
      logs.container.logs.mockImplementation((opts: { follow: boolean }) =>
        opts.follow === refusedFollow ? Promise.reject<FollowStream>(refusal) : Promise.resolve(Buffer.from('')),
      );

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: refusal.message }));
    });

    test('an HTML page with another status is not blamed on ALLOW_LOGS', async () => {
      const failure = Object.assign(new Error('(HTTP code 503) server error - <html></html>'), { statusCode: 503 });
      const logs = openLogs({ backlog: failure });

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: failure.message }));
    });

    test('a 403 on the inspect is not blamed on ALLOW_LOGS and stays an error worth a retry', async () => {
      const refusal = Object.assign(new Error('(HTTP code 403) unexpected - <html></html>'), { statusCode: 403 });
      const logs = openLogs({ inspectFailure: refusal });

      await logs.closed();
      expect(logs.body()).toContain(sseError({ error: refusal.message }));
    });
  });

  describe('viewer disconnect', () => {
    test('destroys the Docker follow stream', async () => {
      const logs = openLogs();
      const live = await logs.following(1);

      await logs.abort();

      expect(live.destroyed).toBe(true);
    });

    test('does not open the Docker events feed when the viewer leaves a live follow', async () => {
      const logs = openLogs();
      const live = await logs.following(1);

      await logs.abort();
      await waitForCondition(() => live.destroyed);
      const unsubscribe = await subscribe(logs.docker as unknown as Dockerode, () => {});

      unsubscribe();

      // One call and a closed feed mean the subscription above was the only one.
      expect(logs.docker.getEvents).toHaveBeenCalledTimes(1);
      expect(logs.events.destroyed).toBe(true);
    });

    test('sends nothing after the disconnect', async () => {
      const logs = openLogs();
      const live = await logs.following(1);
      live.line('before abort');
      await logs.sent(sseData('before abort'));

      await logs.abort();
      live.line('after abort');

      expect(logs.body()).not.toContain('after abort');
    });

    test('a disconnect after a follow error does not throw', async () => {
      const logs = openLogs();
      (await logs.following(1)).emit('error', new Error('pipe broken'));
      await logs.closed();

      await logs.abort();

      expect(logs.body()).toContain(sseError({ error: 'pipe broken' }));
    });

    test('destroys a follow stream that Docker hands over after the disconnect', async () => {
      const logs = openLogs();
      const handedOver = new FollowStream();
      logs.container.logs.mockImplementation((opts: { follow: boolean }) => {
        if (!opts.follow) return Promise.resolve(Buffer.alloc(0));
        void logs.abort();
        return Promise.resolve(handedOver);
      });

      await waitForCondition(() => handedOver.destroyed);

      expect(handedOver.listenerCount('data')).toBe(0);
      expect(logs.body()).toContain('event: backlog_done');
    });
  });

  describe('heartbeat', () => {
    test('sends an SSE comment every 5 seconds and stops when the stream closes', async () => {
      const originalSetInterval = globalThis.setInterval;
      const originalClearInterval = globalThis.clearInterval;
      const heartbeats: { beat: () => void; ms: number }[] = [];
      const cleared: unknown[] = [];
      globalThis.setInterval = ((beat: () => void, ms: number) => {
        heartbeats.push({ beat, ms });
        return 999;
      }) as typeof setInterval;
      globalThis.clearInterval = (id: unknown) => {
        cleared.push(id);
      };

      try {
        const logs = openLogs();
        await waitForCondition(() => heartbeats.length > 0);

        expect(heartbeats.map((heartbeat) => heartbeat.ms)).toEqual([5000]);
        heartbeats[0].beat();
        await logs.sent(':\n\n');

        await logs.abort();
        expect(cleared).toContain(999);
      } finally {
        globalThis.setInterval = originalSetInterval;
        globalThis.clearInterval = originalClearInterval;
      }
    });
  });
});
