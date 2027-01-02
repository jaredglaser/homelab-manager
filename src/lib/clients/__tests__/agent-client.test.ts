import type { ComposeProgressFrame } from '@homelab-manager/agent/types/protocol';
import type { ComposeRunEvent, ComposeRunListener } from '@/lib/clients/agent-compose-stream';
import { describe, it, expect, beforeEach, afterEach, jest, mock, spyOn } from 'bun:test';
import { AgentClient, AgentClientError } from '../agent-client';
import { NOT_ANSWERING_BODY_TIMEOUT_MS } from '@/lib/clients/agent-identity';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';
import type { AgentDeployResponse } from '@/lib/deploy/types';
import { agentResponse } from '@/lib/test/agent-response';
import { failedDeployReason } from '@/lib/stacks/deploy-outcome-toast';
import { BROKEN_AGENT_ACTION_CONNECTION_MESSAGE, UNREADABLE_AGENT_ACTION_REPLY_MESSAGE, UNREADABLE_AGENT_REPLY_MESSAGE } from '@/lib/errors/agent-messages';

function chunkedBody(chunks: Array<Uint8Array | Error>): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let index = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[index++];
      if (next instanceof Error) controller.error(next);
      else controller.enqueue(next);
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

function smallChunks(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < bytes.byteLength; at += size) pieces.push(bytes.slice(at, at + size));
  return chunkedBody(pieces).body;
}

const envFileCheck = { sentHashes: ['abc'], hasValues: true };

describe('AgentClient', () => {
  let client: AgentClient;
  let fetchMock: ReturnType<typeof mock>;
  let signer: ReturnType<typeof mock<() => Promise<string>>>;

  beforeEach(() => {
    fetchMock = mock();
    signer = mock(async () => 'mock-jwt');
    client = new AgentClient({
      agentUrl: 'http://agent:9090',
      signer,
      timeoutMs: 5000,
      fetchFn: fetchMock as unknown as typeof fetch,
      caCertPem: null,
    });
  });

  describe('deploy', () => {
    it('sends POST to /stacks/deploy with correct headers and body', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'deployed', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.deploy({
        stack: 'plex',
        composeContent: 'version: "3"',
        envContent: 'KEY=val', envFileCheck,
        action: 'deploy',
      });

      expect(result.success).toBe(true);
      expect(result.logs).toBe('deployed');

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/deploy');
      expect(options.method).toBe('POST');
      expect(options.headers['Authorization']).toBe('Bearer mock-jwt');
      expect(options.headers['Content-Type']).toBe('application/json');

      const body = JSON.parse(options.body);
      expect(body.stack).toBe('plex');
      expect(body.composeContent).toBe('version: "3"');
    });

    it('throws AgentClientError on non-200 response', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse('Internal Server Error', { status: 500 })
      );

      await expect(client.deploy({
        stack: 'plex',
        composeContent: 'version: "3"',
        envContent: '', envFileCheck,
        action: 'deploy',
      })).rejects.toThrow(AgentClientError);
    });

    it('reads the failure code out of a coded error body, and keeps its JSON out of the message', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ error: "Stack 'plex' not found", code: 'stack_not_found' }), { status: 404 })
      );

      let thrown: unknown;
      try {
        await client.deploy({
          stack: 'plex',
          composeContent: 'version: "3"',
          envContent: '', envFileCheck,
          action: 'deploy',
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).code).toBe('stack_not_found');
      expect((thrown as AgentClientError).message).toBe("Agent returned 404: Stack 'plex' not found");
    });

    it('appends the body detail to the message', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(
          JSON.stringify({ error: 'Failed to restart container', code: 'container_control_failed', detail: 'no such container' }),
          { status: 500 }
        )
      );

      let thrown: unknown;
      try {
        await client.deploy({
          stack: 'plex',
          composeContent: 'version: "3"',
          envContent: '', envFileCheck,
          action: 'deploy',
        });
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).message).toBe('Agent returned 500: Failed to restart container: no such container');
      expect((thrown as AgentClientError).code).toBe('container_control_failed');
    });

    it('keeps a code this manager does not know off the error, and the body text on it', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ error: 'Something new went wrong', code: 'invented_later' }), { status: 400 })
      );

      let thrown: unknown;
      try {
        await client.deploy({
          stack: 'plex',
          composeContent: 'version: "3"',
          envContent: '', envFileCheck,
          action: 'deploy',
        });
      } catch (err) {
        thrown = err;
      }

      expect((thrown as AgentClientError).code).toBeUndefined();
      expect((thrown as AgentClientError).message).toBe('Agent returned 400: Something new went wrong');
    });

    describe('failure body', () => {
      let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

      beforeEach(() => {
        errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      });

      afterEach(() => {
        errorSpy.mockRestore();
      });

      async function failureOf(response: Response, call: () => Promise<unknown> = () => client.restartContainer('abc123')): Promise<AgentClientError> {
        fetchMock.mockResolvedValueOnce(response);
        try {
          await call();
        } catch (err) {
          expect(err).toBeInstanceOf(AgentClientError);
          return err as AgentClientError;
        }
        throw new Error('expected the call to fail');
      }

      it('keeps a short non-JSON error body as the message', async () => {
        const thrown = await failureOf(agentResponse('<html>Bad Gateway</html>', { status: 500 }));

        expect(thrown.message).toBe('Agent returned 500: <html>Bad Gateway</html>');
        expect(thrown.code).toBeUndefined();
      });

      it('flattens a multi-line HTML page to one line', async () => {
        const thrown = await failureOf(agentResponse('<html>\n<head><title>502 Bad Gateway</title></head>\r\n<body>nginx</body>\n</html>\n', { status: 502 }));

        expect(thrown.message).toBe('Agent returned 502: <html> <head><title>502 Bad Gateway</title></head> <body>nginx</body> </html>');
        expect(thrown.statusCode).toBe(502);
        expect(thrown.code).toBeUndefined();
      });

      it('replaces newlines and control characters in a plain-text body so it cannot forge a log line', async () => {
        const thrown = await failureOf(agentResponse('first\nsecond\r\n\u0000\u001b[31mred\u007f', { status: 500 }));

        expect(thrown.message).toBe('Agent returned 500: first second [31mred');
      });

      it('cuts a long non-JSON body to 300 characters and cancels the stream', async () => {
        const chunk = new TextEncoder().encode('x'.repeat(4096));
        const { body, cancelled } = chunkedBody(Array.from({ length: 64 }, () => chunk));
        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.message).toBe(`Agent returned 500: ${'x'.repeat(300)}...`);
        expect(cancelled()).toBe(true);
      });

      it('stops reading a body that never ends once the cap is passed', async () => {
        const chunk = new TextEncoder().encode('y'.repeat(4096));
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            controller.enqueue(chunk);
          },
        });

        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.message).toBe(`Agent returned 500: ${'y'.repeat(300)}...`);
        expect(pulls).toBe(8192 / 4096 + 1);
      });

      it.each([['a number', 42], ['null', null]])('shows the text that arrived when the detail is %s, which the contract forbids', async (_name, detail) => {
        const body = JSON.stringify({ error: 'Failed to run compose', code: 'compose_spawn_failed', detail });
        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.message).toBe(`Agent returned 500: ${body}`);
        expect(thrown.code).toBeUndefined();
      });

      it.each([['no code', undefined], ['a code this manager does not know', 'not_a_route_code']])(
        'keeps the message of an error body with %s and leaves the code unset',
        async (_name, code) => {
          const thrown = await failureOf(agentResponse(JSON.stringify({ error: 'Failed to run compose', code }), { status: 500 }));

          expect(thrown.message).toBe('Agent returned 500: Failed to run compose');
          expect(thrown.code).toBeUndefined();
        },
      );

      it('keeps the code of a coded body just under the read cap, delivered in small chunks', async () => {
        const encoded = new TextEncoder().encode(JSON.stringify({ error: 'e'.repeat(7500), code: 'stack_not_found' }));
        const thrown = await failureOf(agentResponse(smallChunks(encoded, 1024), { status: 404 }));

        expect(thrown.code).toBe('stack_not_found');
        expect(thrown.message).toBe(`Agent returned 404: ${'e'.repeat(300)}...`);
      });

      it('loses the code of a coded body of 8200 bytes delivered as 8192 and 8', async () => {
        const prefix = '{"error":"';
        const suffix = '","code":"stack_not_found"}';
        const encoded = new TextEncoder().encode(`${prefix}${'e'.repeat(8200 - prefix.length - suffix.length)}${suffix}`);
        expect(encoded.byteLength).toBe(8200);
        const { body, cancelled } = chunkedBody([encoded.slice(0, 8192), encoded.slice(8192)]);

        const thrown = await failureOf(agentResponse(body, { status: 404 }));

        expect(thrown.code).toBeUndefined();
        expect(thrown.message).toBe(`Agent returned 404: ${prefix}${'e'.repeat(300 - prefix.length)}...`);
        expect(cancelled()).toBe(true);
      });

      it('reads exactly the chunks up to the cap and no further', async () => {
        let pulls = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            controller.enqueue(new TextEncoder().encode('z'.repeat(1024)));
          },
        });

        await failureOf(agentResponse(body, { status: 500 }));

        expect(pulls).toBe(8192 / 1024 + 1);
      });

      it('keeps a multi-byte character that is split across two chunks', async () => {
        const encoded = new TextEncoder().encode('caf\u00e9 is down');
        const { body } = chunkedBody([encoded.slice(0, 4), encoded.slice(4)]);

        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.message).toBe('Agent returned 500: caf\u00e9 is down');
      });

      it('flattens and cuts the error and detail of a coded body separately and keeps its code', async () => {
        const thrown = await failureOf(
          agentResponse(
            JSON.stringify({ error: 'Failed to\nrun compose', code: 'compose_spawn_failed', detail: `line one\nline two ${'d'.repeat(400)}` }),
            { status: 500 },
          ),
        );

        expect(thrown.message).toBe(`Agent returned 500: Failed to run compose: line one line two ${'d'.repeat(282)}...`);
        expect(thrown.code).toBe('compose_spawn_failed');
      });

      it('drops a detail that is empty once its control characters are removed', async () => {
        const thrown = await failureOf(
          agentResponse(JSON.stringify({ error: 'Failed to run compose', code: 'compose_spawn_failed', detail: '\n\t ' }), { status: 500 }),
        );

        expect(thrown.message).toBe('Agent returned 500: Failed to run compose');
      });

      it('cuts the error text of a coded body that is a single very long line', async () => {
        const thrown = await failureOf(
          agentResponse(JSON.stringify({ error: 'e'.repeat(1000), code: 'stack_not_found' }), { status: 404 }),
        );

        expect(thrown.message).toBe(`Agent returned 404: ${'e'.repeat(300)}...`);
        expect(thrown.code).toBe('stack_not_found');
      });

      it.each([['a JSON string', '"oops"'], ['an array', '[]'], ['null', 'null'], ['a number', '42'], ['an object with no error text', '{"error":7}']])(
        'keeps %s body as plain text with no code',
        async (_name, text) => {
          const thrown = await failureOf(agentResponse(text, { status: 500 }));

          expect(thrown.message).toBe(`Agent returned 500: ${text}`);
          expect(thrown.code).toBeUndefined();
        },
      );

      it('reports an empty body with the status alone', async () => {
        const thrown = await failureOf(agentResponse('', { status: 500 }));

        expect(thrown.message).toBe('Agent returned 500: ');
        expect(thrown.statusCode).toBe(500);
        expect(thrown.code).toBeUndefined();
      });

      it('reads a coded body that is cut off by the read cap as an unreadable body with no code', async () => {
        const encoded = new TextEncoder().encode(JSON.stringify({ error: 'e'.repeat(20_000), code: 'stack_not_found' }));
        const { body } = chunkedBody(Array.from({ length: 5 }, (_, i) => encoded.slice(i * 4096, (i + 1) * 4096)));

        const thrown = await failureOf(agentResponse(body, { status: 404 }));

        expect(thrown.message).toBe(`Agent returned 404: {"error":"${'e'.repeat(300 - '{"error":"'.length)}...`);
        expect(thrown.code).toBeUndefined();
      });

      it('keeps what arrived when the body stream errors mid-read', async () => {
        const { body } = chunkedBody([new TextEncoder().encode('upstream said: conn'), new Error('connection reset')]);

        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown).toBeInstanceOf(AgentClientError);
        expect(thrown.message).toBe('Agent returned 500: upstream said: conn');
        expect(thrown.statusCode).toBe(500);
      });

    });

    describe('compose failure result', () => {
      let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

      beforeEach(() => {
        errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      });

      afterEach(() => {
        errorSpy.mockRestore();
      });

      const deployPayload = { stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck, action: 'deploy' as const };
      const finalLine = 'Error response from daemon: pull access denied for foo/bar, repository does not exist or may require authorization';
      const pullLog = [...Array.from({ length: 400 }, (_, i) => ` Container app-${String(i).padStart(3, '0')}  Pulling fs layer sha256:${'a'.repeat(24)}`), finalLine].join('\n');
      const calls: Array<[string, () => Promise<AgentDeployResponse>, string]> = [
        ['deploy', () => client.deploy(deployPayload), '/stacks/deploy'],
        ['update', () => client.update({ stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck }), '/stacks/update'],
        ['teardown', () => client.teardown('plex'), '/stacks/teardown'],
        ['restart', () => client.restart({ stack: 'plex', scope: 'stack' }), '/stacks/restart'],
        ['start', () => client.start({ stack: 'plex', scope: 'stack' }), '/stacks/start'],
        ['stop', () => client.stop({ stack: 'plex', scope: 'stack' }), '/stacks/stop'],
      ];

      async function failureOf(response: Response): Promise<AgentClientError> {
        fetchMock.mockResolvedValueOnce(response);
        try {
          await client.deploy(deployPayload);
        } catch (err) {
          expect(err).toBeInstanceOf(AgentClientError);
          return err as AgentClientError;
        }
        throw new Error('expected the deploy to fail');
      }

      it.each(calls)('%s returns a failed result with the whole stdout and stderr from an HTTP 500', async (_name, call, path) => {
        fetchMock.mockResolvedValueOnce(
          agentResponse(JSON.stringify({ status: 'failed', exitCode: 1, stdout: 'created network', stderr: pullLog }), { status: 500 }),
        );

        const result = await call();

        expect(pullLog.length).toBeGreaterThan(20_000);
        expect(result.success).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.logs).toBe(`created network\n${pullLog}`);
        expect(fetchMock.mock.calls).toHaveLength(1);
        expect(fetchMock.mock.calls[0][0]).toBe(`http://agent:9090${path}`);
      });

      it('keeps the timed out text in front of the stderr', async () => {
        fetchMock.mockResolvedValueOnce(
          agentResponse(JSON.stringify({ status: 'failed', exitCode: 143, stdout: '', stderr: 'Process timed out after 300s. pulling layer 3/9' }), { status: 500 }),
        );

        const result = await client.deploy(deployPayload);

        expect(result).toEqual({ success: false, logs: 'Process timed out after 300s. pulling layer 3/9', exitCode: 143 });
      });

      it('accepts a failed result with no exit code', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', stdout: '', stderr: 'boom' }), { status: 500 }));

        expect(await client.deploy(deployPayload)).toEqual({ success: false, logs: 'boom' });
      });

      it('does not retry a failed result, because that would run compose again', async () => {
        const timers = mockSetTimeout({ fireImmediately: true });
        try {
          fetchMock.mockImplementation(() =>
            Promise.resolve(agentResponse(JSON.stringify({ status: 'failed', exitCode: 1, stdout: '', stderr: 'boom' }), { status: 503 })),
          );

          const result = await client.deploy(deployPayload);

          expect(result.success).toBe(false);
          expect(fetchMock.mock.calls).toHaveLength(1);
          expect(timers.delays).toEqual([]);
        } finally {
          timers.restore();
        }
      });

      it('still throws the bounded message and the code for a coded error body', async () => {
        const thrown = await failureOf(
          agentResponse(JSON.stringify({ error: "Stack 'plex' not found", code: 'stack_not_found' }), { status: 404 }),
        );

        expect(thrown).toBeInstanceOf(AgentClientError);
        expect(thrown.message).toBe("Agent returned 404: Stack 'plex' not found");
        expect(thrown.code).toBe('stack_not_found');
      });

      it('says the action may have run for an HTML 500 page, and logs what arrived', async () => {
        const thrown = await failureOf(agentResponse(`<html>\n<body>${'p'.repeat(500)}</body>\n</html>`, { status: 500 }));

        expect(thrown.message).toBe(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE);
        expect(errorSpy.mock.calls.join()).toContain('/stacks/deploy (HTTP 500): not JSON: ');
      });

      it.each([
        ['a numeric stderr and no stdout', { status: 'failed', exitCode: 1, stderr: 5 }, 'stdout'],
        ['no output fields', { status: 'failed', exitCode: 1 }, 'stdout'],
        ['a success status', { status: 'success', stdout: '', stderr: '' }, 'status'],
        ['a string exit code', { status: 'failed', exitCode: '1', stdout: 'out', stderr: 'boom' }, 'exitCode'],
        ['a missing stdout', { status: 'failed', exitCode: 2, stderr: 'boom' }, 'stdout'],
        ['a missing stderr', { status: 'failed', exitCode: 2, stdout: 'out' }, 'stderr'],
        ['a numeric stdout beside a string stderr', { status: 'failed', exitCode: 2, stdout: 9, stderr: 'boom' }, 'stdout'],
      ])('says the action may have run for a body with %s, and logs the field', async (_name, body, field) => {
        const thrown = await failureOf(agentResponse(JSON.stringify(body), { status: 500 }));

        expect(thrown.statusCode).toBe(500);
        expect(thrown.message).toBe(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE);
        expect(errorSpy.mock.calls.join()).toMatch(new RegExp(`reply to POST http\\S+/stacks/deploy \\(HTTP 500\\): ${field}: `));
      });

      it('lets the error envelope win over a failed result that carries the same fields', async () => {
        const thrown = await failureOf(
          agentResponse(JSON.stringify({ status: 'failed', error: 'Stack is busy', code: 'stack_not_found', stdout: '', stderr: 'boom' }), { status: 500 }),
        );

        expect(thrown.message).toBe('Agent returned 500: Stack is busy');
        expect(thrown.code).toBe('stack_not_found');
      });

      it('returns the output of a failed run that matches the contract', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', exitCode: 2, stdout: 'out', stderr: 'boom' }), { status: 500 }));

        expect(await client.deploy(deployPayload)).toEqual({ success: false, logs: 'out\nboom', exitCode: 2 });
      });

      it('names the exit code when a failed run printed nothing', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', exitCode: 137, stdout: '', stderr: '' }), { status: 500 }));

        expect(await client.deploy(deployPayload)).toEqual({ success: false, logs: 'docker compose exited with code 137', exitCode: 137 });
      });

      it('returns a failed run whose process never reported an exit code', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', exitCode: null, stdout: 'out', stderr: 'boom' }), { status: 500 }));

        expect(await client.deploy(deployPayload)).toEqual({ success: false, logs: 'out\nboom', exitCode: null });
      });

      it('says the process was killed when a failed run printed nothing and its exit code is null', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', exitCode: null, stdout: '', stderr: '' }), { status: 500 }));

        expect(await client.deploy(deployPayload)).toEqual({
          success: false,
          logs: 'docker compose was killed and never reported an exit code',
          exitCode: null,
        });
      });

      it('says so when a failed run printed nothing and sent no exit code', async () => {
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', stdout: '\n', stderr: ' ' }), { status: 500 }));

        expect(await client.restart({ stack: 'plex', scope: 'stack' })).toEqual({ success: false, logs: 'docker compose failed with no output' });
      });

      it('throws for a failed result on a 4xx status', async () => {
        const thrown = await failureOf(agentResponse(JSON.stringify({ status: 'failed', exitCode: 1, stdout: '', stderr: 'boom' }), { status: 400 }));

        expect(thrown.statusCode).toBe(400);
        expect(thrown.message).toBe('Agent returned 400: {"status":"failed","exitCode":1,"stdout":"","stderr":"boom"}');
      });

      it('reads only the bounded 8KB of a 4xx body on a compose route', async () => {
        const encoded = new TextEncoder().encode(JSON.stringify({ error: 'e'.repeat(20_000), code: 'stack_not_found' }));
        const { body, cancelled } = chunkedBody(Array.from({ length: 5 }, (_, i) => encoded.slice(i * 4096, (i + 1) * 4096)));

        const thrown = await failureOf(agentResponse(body, { status: 404 }));

        expect(thrown.code).toBeUndefined();
        expect(cancelled()).toBe(true);
      });

      it('says the action may have run when the body stream errors', async () => {
        const { body } = chunkedBody([new TextEncoder().encode('{"status":"failed","stderr":"pull'), new Error('connection reset')]);

        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.statusCode).toBe(500);
        expect(thrown.message).toBe(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE);
        expect(String(errorSpy.mock.calls.at(-1)?.[0])).toEndWith('/stacks/deploy (HTTP 500): the body did not arrive whole');
      });

      it('throws an AgentClientError when the body stream errors before any text', async () => {
        const { body } = chunkedBody([new Error('connection reset')]);

        const thrown = await failureOf(agentResponse(body, { status: 500 }));

        expect(thrown.statusCode).toBe(500);
        expect(thrown.message).toBe(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE);
      });
    });

    it('throws AgentClientError when agent URL returns a redirect (3xx)', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(null, { status: 301, headers: { Location: 'http://169.254.169.254/metadata' } })
      );

      await expect(client.deploy({
        stack: 'plex',
        composeContent: 'version: "3"',
        envContent: '', envFileCheck,
        action: 'deploy',
      })).rejects.toThrow(/redirect/);
    });

    it('passes redirect: manual to fetch', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'ok', stderr: '' }), { status: 200 })
      );

      await client.deploy({ stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck, action: 'deploy' });

      const [, options] = fetchMock.mock.calls[0];
      expect(options.redirect).toBe('manual');
    });
  });

  describe('update', () => {
    it('sends POST to /stacks/update with stack, composeContent, envContent (no forceRecreate)', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'pulled + up', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.update({
        stack: 'plex',
        composeContent: 'version: "3"',
        envContent: 'KEY=val', envFileCheck,
      });

      expect(result.success).toBe(true);
      expect(result.logs).toBe('pulled + up');

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/update');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body).toEqual({ stack: 'plex', composeContent: 'version: "3"', envContent: 'KEY=val', envFileCheck });
      expect(body.forceRecreate).toBeUndefined();
    });

    it('maps a 404 to a friendly "agent does not support image updates" message', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse('Not Found', { status: 404 }));

      let thrown: unknown;
      try {
        await client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).message).toBe(
        'Agent on agent:9090 does not support image updates. Update the agent container and retry.',
      );
      expect((thrown as AgentClientError).statusCode).toBe(404);
    });

    it('keeps a coded 404 as it is instead of calling the agent old', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ error: "Stack 'plex' not found", code: 'stack_not_found' }), { status: 404 }),
      );

      let thrown: unknown;
      try {
        await client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck });
      } catch (err) {
        thrown = err;
      }
      expect((thrown as AgentClientError).message).toBe("Agent returned 404: Stack 'plex' not found");
      expect((thrown as AgentClientError).code).toBe('stack_not_found');
    });

    it('passes through non-404 errors unchanged', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse('Internal Server Error', { status: 500 }));

      let thrown: unknown;
      try {
        await client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).statusCode).toBe(500);
      expect((thrown as AgentClientError).message).not.toContain('does not support image updates');
    });

    it('uses the 960_000ms (16 min) per-attempt timeout', async () => {
      const abortSpy = spyOn(AbortSignal, 'timeout');
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'ok', stderr: '' }), { status: 200 })
      );

      await client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck });

      expect(abortSpy).toHaveBeenCalledWith(960_000);
      abortSpy.mockRestore();
    });
  });

  describe('getStackInventory', () => {
    it('returns parsed stack inventory from the agent', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({
          stacks: [
            { name: 'grafana', hasComposeFile: true, composeHash: 'hash-1' },
            { name: 'plex', hasComposeFile: true, composeHash: 'hash-2' },
          ],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.getStackInventory();

      expect(result).toEqual({
        stacks: [
          { name: 'grafana', hasComposeFile: true, composeHash: 'hash-1' },
          { name: 'plex', hasComposeFile: true, composeHash: 'hash-2' },
        ],
        errors: [],
      });
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/inventory');
    });

    it('carries per-stack read errors through to the caller', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({
          stacks: [{ name: 'grafana', hasComposeFile: true, composeHash: 'hash-1' }],
          errors: [{ name: 'plex', message: 'EACCES: permission denied' }],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.getStackInventory();

      expect(result.stacks).toEqual([{ name: 'grafana', hasComposeFile: true, composeHash: 'hash-1' }]);
      expect(result.errors).toEqual([{ name: 'plex', message: 'EACCES: permission denied' }]);
    });

    it('stops waiting for a retry and sends no other request once its signal aborts', async () => {
      const deadline = new AbortController();
      const reason = new DOMException('The operation timed out.', 'TimeoutError');
      const infoSpy = spyOn(console, 'info').mockImplementation(() => deadline.abort(reason));
      fetchMock.mockImplementation(async () => agentResponse('starting', { status: 503 }));

      try {
        const thrown: unknown = await client.getStackInventory(deadline.signal).catch((err: unknown) => err);

        expect(thrown).toBe(reason);
        expect(infoSpy).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('ends the request in flight when its signal aborts, and does not retry it', async () => {
      const deadline = new AbortController();
      fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error), { once: true });
        deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      }));

      const thrown: unknown = await client.getStackInventory(deadline.signal).catch((err: unknown) => err);

      expect((thrown as AgentClientError).wasTimeout).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getStackCompose', () => {
    it('requests compose content for a specific stack', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({
          stack: 'plex',
          composeContent: 'services: {}',
          composeHash: 'hash-1',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.getStackCompose('plex');

      expect(result).toEqual({
        stack: 'plex',
        composeContent: 'services: {}',
        composeHash: 'hash-1',
      });
      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/compose?stack=plex');
    });
  });

  describe('teardown', () => {
    it('sends POST to /stacks/teardown', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'torn down', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.teardown('plex');
      expect(result.success).toBe(true);

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/teardown');
    });
  });

  describe('restart', () => {
    it('sends POST to /stacks/restart with scope:stack body', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: 'restarted', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.restart({ stack: 'plex', scope: 'stack' });
      expect(result.success).toBe(true);
      expect(result.logs).toBe('restarted');

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/restart');
      const body = JSON.parse(options.body);
      expect(body.stack).toBe('plex');
      expect(body.scope).toBe('stack');
    });

    it('sends service name when scope is service', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      await client.restart({ stack: 'plex', scope: 'service', service: 'web' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.scope).toBe('service');
      expect(body.service).toBe('web');
    });
  });

  describe('start', () => {
    it('sends POST to /stacks/start with scope:stack body', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.start({ stack: 'plex', scope: 'stack' });
      expect(result.success).toBe(true);

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/start');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body.stack).toBe('plex');
      expect(body.scope).toBe('stack');
      expect(body.service).toBeUndefined();
    });

    it('sends service name when scope is service', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      await client.start({ stack: 'plex', scope: 'service', service: 'web' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.scope).toBe('service');
      expect(body.service).toBe('web');
    });
  });

  describe('stop', () => {
    it('sends POST to /stacks/stop with scope:stack body', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.stop({ stack: 'plex', scope: 'stack' });
      expect(result.success).toBe(true);

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/stacks/stop');
    });

    it('sends service name when scope is service', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      await client.stop({ stack: 'plex', scope: 'service', service: 'db' });
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.service).toBe('db');
    });
  });

  describe('startContainer', () => {
    it('sends POST to /containers/:id/start', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success' }), { status: 200 })
      );

      await client.startContainer('abc123');

      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/containers/abc123/start');
      expect(options.method).toBe('POST');
      expect(options.headers['Authorization']).toBe('Bearer mock-jwt');
    });

    it('throws AgentClientError on non-200 response', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse('Container not found', { status: 404 })
      );
      await expect(client.startContainer('missing')).rejects.toThrow(AgentClientError);
    });
  });

  describe('stopContainer', () => {
    it('sends POST to /containers/:id/stop', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success' }), { status: 200 })
      );

      await client.stopContainer('abc123');

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/containers/abc123/stop');
    });

    it('throws AgentClientError when container is already stopped (409)', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ error: 'container already stopped' }), { status: 409 })
      );
      await expect(client.stopContainer('abc123')).rejects.toThrow(AgentClientError);
    });
  });

  describe('restartContainer', () => {
    it('sends POST to /containers/:id/restart', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({ status: 'success' }), { status: 200 })
      );

      await client.restartContainer('abc123');

      const [url] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent:9090/containers/abc123/restart');
    });
  });

  describe('health', () => {
    it('returns agent info from GET /info', async () => {
      fetchMock.mockResolvedValueOnce(
        agentResponse(JSON.stringify({
          status: 'healthy',
          agentVersion: '0.1.0',
          capabilities: {
            docker: { available: true, version: '24.0.7', apiVersion: '1.43' },
            zfs: { available: false },
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

      const result = await client.health();
      expect(result.status).toBe('healthy');
      expect(result.version).toBe('0.1.0');
      expect(fetchMock.mock.calls[0][0]).toBe('http://agent:9090/info');
    });

    it('throws AgentClientError when agent is unreachable', async () => {
      // Network errors retry up to 3 times: reject all attempts.
      const timers = mockSetTimeout({ fireImmediately: true });
      try {
        fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));

        await expect(client.health()).rejects.toThrow(AgentClientError);
        expect(timers.delays).toEqual([1000, 2000]);
      } finally {
        timers.restore();
      }
    });

    it('mints a fresh JWT per request via signer', async () => {
      let counter = 0;
      const signer = async () => `jwt-${++counter}`;
      const fetchFn = mock(async () =>
        agentResponse(JSON.stringify({ status: 'healthy', agentVersion: '1.0.0', capabilities: { docker: { available: true } } }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      ) as unknown as typeof fetch & { mock: { calls: Array<[string, RequestInit]> } };
      const client = new AgentClient({ agentUrl: 'http://x', signer, fetchFn, caCertPem: null });
      await client.health();
      await client.health();
      const headers0 = fetchFn.mock.calls[0]?.[1]?.headers as Record<string, string>;
      const headers1 = fetchFn.mock.calls[1]?.[1]?.headers as Record<string, string>;
      expect(headers0?.Authorization).toBe('Bearer jwt-1');
      expect(headers1?.Authorization).toBe('Bearer jwt-2');
    });
  });

  describe('a failure without the agent identity header', () => {
    let timers: TimerMock;
    let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

    beforeEach(() => {
      timers = mockSetTimeout({ fireImmediately: true });
      errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      timers.restore();
      errorSpy.mockRestore();
    });

    const loggedLines = () => errorSpy.mock.calls.map((call) => String(call[0]));

    const NOT_ANSWERING = (status: number) =>
      `Something other than the agent answered (HTTP ${status}). Check that the agent URL points at the agent and that any proxy in front of it is running, then try again.`;
    const deployPayload = { stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck, action: 'deploy' as const };
    const composeCalls: Array<[string, () => Promise<AgentDeployResponse>]> = [
      ['deploy', () => client.deploy(deployPayload)],
      ['update', () => client.update({ stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck })],
      ['teardown', () => client.teardown('plex')],
      ['restart', () => client.restart({ stack: 'plex', scope: 'stack' })],
      ['start', () => client.start({ stack: 'plex', scope: 'stack' })],
      ['stop', () => client.stop({ stack: 'plex', scope: 'stack' })],
    ];

    async function failureOf(call: () => Promise<unknown>): Promise<AgentClientError> {
      try {
        await call();
      } catch (err) {
        expect(err).toBeInstanceOf(AgentClientError);
        return err as AgentClientError;
      }
      throw new Error('expected the call to fail');
    }

    it('reports a proxy 502 page as something other than the agent, with the pinned copy', async () => {
      const page = '<html>\n<head><title>502 Bad Gateway</title></head>\r\n<body>nginx</body>\n</html>\n';
      fetchMock.mockImplementation(() => Promise.resolve(new Response(page, { status: 502, headers: { 'content-type': 'text/html' } })));

      const thrown = await failureOf(() => client.deploy(deployPayload));

      expect(thrown.message).toBe(NOT_ANSWERING(502));
      expect(thrown.code).toBe('agent_not_answering');
      expect(thrown.statusCode).toBe(502);
      expect(thrown.wasTimeout).toBe(false);
      expect(fetchMock.mock.calls).toHaveLength(1);
    });

    it.each(composeCalls)('accepts a header-less 200 result on %s', async (_name, call) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'success', stdout: 'ok', stderr: '' }), { status: 200 }));

      const result = await call();

      expect(result).toEqual({ success: true, logs: 'ok' });
      expect(fetchMock.mock.calls).toHaveLength(1);
    });

    it('accepts a header-less 200 on a control call and on a read', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ status: 'success' }), { status: 200 }));
      await client.restartContainer('abc123');

      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ stacks: [] }), { status: 200 }));
      expect(await client.getStackInventory()).toEqual({ stacks: [], errors: [] });
    });

    it('recovers when a retried read reaches the agent', async () => {
      fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
      fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ stacks: [] })));

      expect(await client.getStackInventory()).toEqual({ stacks: [], errors: [] });
      expect(fetchMock.mock.calls).toHaveLength(2);
    });

    it('keeps the body text out of the message and every own property, and logs a flattened, bounded excerpt once', async () => {
      const body = `first\r\nsecond\u0000\u001b[31m${'z'.repeat(1000)}`;
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 500 }));

      const thrown = await failureOf(() => client.restartContainer('abc123'));

      expect(thrown.message).toBe(NOT_ANSWERING(500));
      const carried = Object.getOwnPropertyNames(thrown).map((name) => String((thrown as unknown as Record<string, unknown>)[name]));
      expect(carried.join('\n')).not.toContain('first');
      expect(Bun.inspect(thrown)).not.toContain('first');
      expect(loggedLines()).toEqual([
        `[AgentClient] Something other than the agent answered http://agent:9090/containers/abc123/restart: HTTP 500: first second [31m${'z'.repeat(283)}...`,
      ]);
    });

    it('logs the excerpt of every attempt of a read', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response('<html>nginx</html>', { status: 502 })));

      await failureOf(() => client.getStackInventory());

      const line = '[AgentClient] Something other than the agent answered http://agent:9090/stacks/inventory: HTTP 502: <html>nginx</html>';
      expect(loggedLines()).toEqual([line, line, line]);
    });

    it('names the failure code of a retried attempt in the retry log', async () => {
      const infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
      try {
        fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
        fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
        fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ stacks: [] })));

        await client.getStackInventory();

        expect(infoSpy.mock.calls.map((call) => String(call[0]))).toEqual([
          '[AgentClient] Retry 1/2 for /stacks/inventory after 502 agent_not_answering, waiting 1000ms',
          '[AgentClient] Retry 2/2 for /stacks/inventory after network error, waiting 2000ms',
        ]);
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('ends a read of a body the proxy holds open at the short bound, logs it, and does not retry', async () => {
      const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
      const timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        if (ms !== NOT_ANSWERING_BODY_TIMEOUT_MS) return originalTimeout(ms);
        const bound = new AbortController();
        queueMicrotask(() => bound.abort());
        return bound.signal;
      });
      let cancelled = false;
      const held = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<html>'));
        },
        cancel() {
          cancelled = true;
        },
      });
      fetchMock.mockResolvedValue(new Response(held, { status: 502 }));
      try {
        const thrown = await failureOf(() => client.deploy(deployPayload));

        expect(thrown.code).toBe('agent_not_answering');
        expect(thrown.message).toBe(NOT_ANSWERING(502));
        expect(thrown.wasTimeout).toBe(true);
        expect(fetchMock.mock.calls).toHaveLength(1);
        expect(cancelled).toBe(true);
        expect(loggedLines().some((line) => line.includes(`timed out after ${NOT_ANSWERING_BODY_TIMEOUT_MS} ms with 6 bytes read`))).toBe(true);
        expect(loggedLines().some((line) => line.endsWith('HTTP 502 (body read timed out): <html>'))).toBe(true);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('still retries a read after a 502 whose body ends in a stream error', async () => {
      const { body } = chunkedBody([new TextEncoder().encode('<html>'), new Error('connection reset')]);
      fetchMock.mockResolvedValueOnce(new Response(body, { status: 502 }));
      fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ stacks: [] })));

      expect(await client.getStackInventory()).toEqual({ stacks: [], errors: [] });
      expect(fetchMock.mock.calls).toHaveLength(2);
      expect(loggedLines().some((line) => line.includes('failed after 6 bytes: connection reset'))).toBe(true);
    });

    it('stops reading a body that never ends and cancels the stream', async () => {
      let cancelled = false;
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1024;
          controller.enqueue(new TextEncoder().encode('y'.repeat(1024)));
        },
        cancel() {
          cancelled = true;
        },
      });
      fetchMock.mockResolvedValueOnce(new Response(stream, { status: 500 }));

      const thrown = await failureOf(() => client.restartContainer('abc123'));

      expect(cancelled).toBe(true);
      expect(sent).toBe(1024 * (8192 / 1024 + 1));
      expect(thrown.code).toBe('agent_not_answering');
      expect(loggedLines()).toEqual([`[AgentClient] Something other than the agent answered http://agent:9090/containers/abc123/restart: HTTP 500: ${'y'.repeat(300)}...`]);
    });

    it('fits the deploy toast whole, so the pipeline records a message the toast does not cut', async () => {
      fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 500 }));

      const thrown = await failureOf(() => client.deploy(deployPayload));

      expect(failedDeployReason(thrown.message, 'nas01')).toBe(thrown.message);
    });

    it('reads a JSON error envelope as not the agent, whatever its body says', async () => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Failed to run compose', code: 'compose_spawn_failed', detail: 'spawn ENOENT' }), { status: 500 }),
      );

      const thrown = await failureOf(() => client.deploy(deployPayload));

      expect(thrown.code).toBe('agent_not_answering');
      expect(thrown.message).toBe(NOT_ANSWERING(500));
      expect(loggedLines().join('\n')).toContain('compose_spawn_failed');
      expect(fetchMock.mock.calls).toHaveLength(1);
    });

    it.each(composeCalls)('%s throws for a typed failed result on a 500 instead of returning it', async (_name, call) => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'failed', exitCode: 1, stdout: 'created network', stderr: 'pull access denied' }), { status: 500 }),
      );

      const thrown = await failureOf(call);

      expect(thrown.code).toBe('agent_not_answering');
      expect(thrown.statusCode).toBe(500);
      expect(loggedLines().join('\n')).toContain('pull access denied');
      expect(fetchMock.mock.calls).toHaveLength(1);
    });

    it('does not call a header-less 404 on update an agent that predates image updates', async () => {
      fetchMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

      const thrown = await failureOf(() => client.update({ stack: 'plex', composeContent: 'version: "3"', envContent: '', envFileCheck }));

      expect(thrown.code).toBe('agent_not_answering');
      expect(thrown.message).toBe(NOT_ANSWERING(404));
    });

    it('applies to the read routes as well', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(new Response('Forbidden', { status: 403 })));

      const reads = [() => client.health(), () => client.getStackInventory(), () => client.getStackCompose('plex')];
      for (const read of reads) {
        const thrown = await failureOf(read);
        expect(thrown.code).toBe('agent_not_answering');
        expect(thrown.message).toBe(NOT_ANSWERING(403));
      }
    });

    it('leaves a failed result with the header as a result, and a coded envelope with the header on its own code', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'failed', exitCode: 1, stdout: 'out', stderr: 'err' }), { status: 500 }));
      expect(await client.deploy(deployPayload)).toEqual({ success: false, logs: 'out\nerr', exitCode: 1 });

      fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ error: 'Failed to run compose', code: 'compose_spawn_failed' }), { status: 500 }));
      const thrown = await failureOf(() => client.deploy(deployPayload));
      expect(thrown.code).toBe('compose_spawn_failed');
      expect(loggedLines()).toEqual([]);
    });

    it.each(['X-Homelab-Agent', 'x-homelab-agent', 'X-HOMELAB-AGENT'])('trusts the header written as %s', async (name) => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Not found', code: 'stack_not_found' }), { status: 404, headers: { [name]: '0.4.0' } }));

      const thrown = await failureOf(() => client.teardown('plex'));

      expect(thrown.code).toBe('stack_not_found');
    });

    it('checks only that the header is there and never reads its value into the error', async () => {
      const hostile = `${'v'.repeat(5000)} <script>alert(1)</script>`;
      fetchMock.mockResolvedValueOnce(new Response('{"error":"x","code":"stack_not_found"}', { status: 404, headers: { 'X-Homelab-Agent': hostile } }));

      const thrown = await failureOf(() => client.teardown('plex'));

      expect(thrown.code).toBe('stack_not_found');
      expect(Bun.inspect(thrown)).not.toContain('<script>');
    });

    it('trusts the header over an HTML body, which is an agent bug and not a proxy', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse('<html>oops</html>', { status: 500, headers: { 'content-type': 'text/html' } }));

      const thrown = await failureOf(() => client.restartContainer('abc123'));

      expect(thrown.code).toBeUndefined();
      expect(thrown.message).toBe('Agent returned 500: <html>oops</html>');
    });

    it('leaves a per-attempt timeout as a timeout with no code', async () => {
      fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));

      const thrown = await failureOf(() => client.deploy(deployPayload));

      expect(thrown.code).toBeUndefined();
      expect(thrown.wasTimeout).toBe(true);
      expect(fetchMock.mock.calls).toHaveLength(1);
    });

    it('leaves a redirect to the redirect failure', async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://elsewhere/' } }));

      const thrown = await failureOf(() => client.deploy(deployPayload));

      expect(thrown.code).toBeUndefined();
      expect(thrown.message).toBe('Agent URL returned an unexpected redirect');
    });
  });

  describe('retry behaviour', () => {
    // Scoped to this block so other describe blocks keep real setTimeout.
    let timers: TimerMock;

    beforeEach(() => {
      timers = mockSetTimeout({ fireImmediately: true });
    });

    afterEach(() => {
      timers.restore();
    });

    const successResponse = () =>
      agentResponse(JSON.stringify({ status: 'success', stdout: 'ok', stderr: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const deployPayload = {
      stack: 'plex',
      composeContent: 'version: "3"',
      envContent: '', envFileCheck,
      action: 'deploy' as const,
    };

    it('success on first attempt → fetch called once, no retry', async () => {
      fetchMock.mockResolvedValueOnce(successResponse());

      const result = await client.deploy(deployPayload);

      expect(result.success).toBe(true);
      expect(fetchMock.mock.calls).toHaveLength(1);
      expect(timers.delays).toEqual([]);
    });

    it('refused on attempts 1 & 2, success on 3 → fetch called 3 times', async () => {
      const refused = Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
      fetchMock.mockRejectedValueOnce(refused);
      fetchMock.mockRejectedValueOnce(refused);
      fetchMock.mockResolvedValueOnce(successResponse());

      const result = await client.deploy(deployPayload);

      expect(result.success).toBe(true);
      expect(fetchMock.mock.calls).toHaveLength(3);
      // 1s then 2s (baseMs 1000, maxExponent 2 → 2^0=1, 2^1=2).
      expect(timers.delays).toEqual([1000, 2000]);
    });

    it('400 on attempt 1 → throws immediately, fetch called once', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse('Bad Request', { status: 400 }));

      let thrown: unknown;
      try {
        await client.deploy(deployPayload);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).statusCode).toBe(400);
      expect(fetchMock.mock.calls).toHaveLength(1);
      expect(timers.delays).toEqual([]);
    });

    it('500 (non-retryable 5xx) → throws immediately, fetch called once', async () => {
      fetchMock.mockResolvedValueOnce(agentResponse('Internal Server Error', { status: 500 }));

      let thrown: unknown;
      try {
        await client.deploy(deployPayload);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).statusCode).toBe(500);
      expect(fetchMock.mock.calls).toHaveLength(1);
      expect(timers.delays).toEqual([]);
    });

    it('per-attempt timeout → throws with wasTimeout true, fetch called exactly once', async () => {
      // Simulate AbortSignal.timeout() rejection with a TimeoutError.
      const timeoutErr = new Error('The operation timed out.');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValueOnce(timeoutErr);

      let thrown: unknown;
      try {
        await client.deploy(deployPayload);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).wasTimeout).toBe(true);
      expect((thrown as AgentClientError).message).toBe(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE);
      expect((thrown as AgentClientError).statusCode).toBeUndefined();
      expect(fetchMock.mock.calls).toHaveLength(1);
      expect(timers.delays).toEqual([]);
    });

    it('AbortError (runtime variant of timeout) → wasTimeout true, no retry', async () => {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      fetchMock.mockRejectedValueOnce(abortErr);

      let thrown: unknown;
      try {
        await client.deploy(deployPayload);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AgentClientError);
      expect((thrown as AgentClientError).wasTimeout).toBe(true);
      expect(fetchMock.mock.calls).toHaveLength(1);
      expect(timers.delays).toEqual([]);
    });
  });

  describe('every call', () => {
    const READS = ['getStackInventory', 'getStackCompose', 'health'];
    // The type lists every public method, so a new method fails the type check until it is added here.
    const CALLS: Record<keyof AgentClient, { reply: () => Promise<unknown>; limitMs: number }> = {
      deploy: { reply: () => client.deploy({ stack: 'plex', composeContent: 'services: {}', envContent: '', envFileCheck, action: 'deploy' }), limitMs: 5000 },
      update: { reply: () => client.update({ stack: 'plex', composeContent: 'services: {}', envContent: '', envFileCheck }), limitMs: 960_000 },
      teardown: { reply: () => client.teardown('plex'), limitMs: 5000 },
      start: { reply: () => client.start({ stack: 'plex', scope: 'stack' }), limitMs: 60_000 },
      stop: { reply: () => client.stop({ stack: 'plex', scope: 'stack' }), limitMs: 60_000 },
      restart: { reply: () => client.restart({ stack: 'plex', scope: 'stack' }), limitMs: 60_000 },
      startContainer: { reply: () => client.startContainer('abc'), limitMs: 60_000 },
      stopContainer: { reply: () => client.stopContainer('abc'), limitMs: 60_000 },
      restartContainer: { reply: () => client.restartContainer('abc'), limitMs: 60_000 },
      cancel: { reply: () => client.cancel({ runId: 'run-1' }), limitMs: 10_000 },
      getStackInventory: { reply: () => client.getStackInventory(), limitMs: 5000 },
      getStackCompose: { reply: () => client.getStackCompose('plex'), limitMs: 5000 },
      health: { reply: () => client.health(), limitMs: 5000 },
    };
    const TRUNCATED = '<cut off>';
    const BAD_REPLIES: Array<[string, string, string]> = [
      ['an HTML login page', '<html>\n<body>Sign in</body></html>', 'not JSON: <html> <body>Sign in</body></html>'],
      ['an empty body', '', 'not JSON: empty body'],
      ['null', 'null', 'the whole body: '],
      ['an array', '[]', 'the whole body: '],
      ['an object with none of the fields', '{}', ': '],
      ['a body that ends early', TRUNCATED, 'the body did not arrive whole: '],
    ];
    const cases = Object.entries(CALLS).flatMap(([name, { reply }]) =>
      BAD_REPLIES.map(([label, body, problem]) => ({ name, label, reply, body, problem })),
    );
    let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

    beforeEach(() => {
      errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it.each(cases)('$name refuses $label, logs why and sends nothing again', async ({ name, reply, body, problem }) => {
      const sent = body === TRUNCATED ? chunkedBody([new TextEncoder().encode('{"sta'), new Error('ECONNRESET')]).body : body;
      fetchMock.mockImplementation(async () => agentResponse(sent));

      const thrown: unknown = await reply().catch((err: unknown) => err);

      if (!(thrown instanceof AgentClientError)) throw new Error('expected an AgentClientError');
      expect(thrown).toMatchObject({
        message: READS.includes(name) ? UNREADABLE_AGENT_REPLY_MESSAGE : UNREADABLE_AGENT_ACTION_REPLY_MESSAGE,
        statusCode: 200,
        wasTimeout: false,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toStartWith(`[AgentClient] Could not read the reply to ${READS.includes(name) ? 'GET' : 'POST'} ${thrown.agentUrl} (HTTP 200): `);
      expect(errorSpy.mock.calls[0][0]).toContain(problem);
    });

    it.each(Object.entries(CALLS))('%s ends when its own time limit passes, with the idle limit of Bun off', async (_name, { reply, limitMs }) => {
      const limit = new AbortController();
      const timeoutSpy = spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
      fetchMock.mockImplementation((_url: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(limit.signal.reason as Error), { once: true });
        limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
        if (!signal) reject(new Error('no time limit attached'));
      }));

      try {
        expect(await reply().catch((err: unknown) => err)).toMatchObject({ wasTimeout: true });
        expect(timeoutSpy.mock.calls).toEqual([[limitMs]]);
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ timeout: false });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    it('marks a body cut off by the time limit as a timeout and does not send the action again', async () => {
      fetchMock.mockImplementation(async () => agentResponse(chunkedBody([new DOMException('The operation timed out.', 'TimeoutError')]).body));

      expect(await client.deploy({ stack: 'plex', composeContent: 'services: {}', envContent: '', envFileCheck, action: 'deploy' }).catch((err: unknown) => err))
        .toMatchObject({ message: UNREADABLE_AGENT_ACTION_REPLY_MESSAGE, wasTimeout: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each<[string, () => Promise<unknown>, unknown, string]>([
      ['a stack entry', () => client.getStackInventory(), { stacks: [{ name: 'plex', hasComposeFile: true }] }, 'stacks.0.composeHash: '],
      ['a compose file', () => client.getStackCompose('plex'), { stack: 'plex', composeContent: 7, composeHash: 'h' }, 'composeContent: '],
      ['a stack action', () => client.teardown('plex'), { status: 'done', stdout: '', stderr: '' }, 'status: '],
      ['a container action', () => client.stopContainer('abc'), { status: 'ok' }, 'status: '],
      ['a container restart', () => client.restartContainer('abc'), { status: 'ok' }, 'status: '],
      ['an exit code too large to be a number', () => client.deploy({ stack: 'plex', composeContent: '', envContent: '', envFileCheck, action: 'deploy' }), '{"status":"success","stdout":"","stderr":"","exitCode":1e999}', 'exitCode: '],
    ])('names the first wrong field of %s in the log', async (_label, call, body, field) => {
      fetchMock.mockResolvedValueOnce(agentResponse(typeof body === 'string' ? body : JSON.stringify(body)));

      await call().catch(() => undefined);

      expect(errorSpy.mock.calls[0][0]).toContain(`(HTTP 200): ${field}`);
    });

    describe('when no usable answer comes', () => {
      const failing = (code: string | undefined, message: string) => () => Promise.reject(Object.assign(new TypeError(message), { code }));
      const callsOf = (reads: boolean) => Object.entries(CALLS).filter(([name]) => READS.includes(name) === reads);
      const BROKEN: Array<[string, () => Promise<Response>]> = [
        ['the connection is reset', failing('ECONNRESET', 'The socket connection was closed unexpectedly')],
        ['an open connection dies under Node', () => Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' }) }))],
        ['an unknown error comes', failing(undefined, 'something new')],
      ];
      const GATEWAY: Array<[string, () => Promise<Response>]> = [502, 503, 504].flatMap((status) => [
        [`a proxy answers ${status}`, async () => new Response('down', { status })],
        [`the agent answers ${status} off its contract`, async () => agentResponse('down', { status })],
      ] satisfies Array<[string, () => Promise<Response>]>);
      const NOT_SENT: Array<[string, () => Promise<Response>]> = ['CERT_HAS_EXPIRED', 'EPROTO'].map((code) => [code, failing(code, 'TLS failed')]);
      const NO_CONNECTION = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EAFNOSUPPORT', 'ETIMEDOUT'];
      let timers: TimerMock;

      beforeEach(() => {
        timers = mockSetTimeout({ fireImmediately: true });
      });

      afterEach(() => {
        timers.restore();
      });

      const failureOf = async (reply: () => Promise<unknown>, answer: () => Promise<Response>) => {
        fetchMock.mockImplementation(answer);
        return await reply().catch((err: unknown) => err);
      };

      it.each(BROKEN)('says that an action may have run, logs why and sends it once when %s', async (_label, answer) => {
        const cause: unknown = await answer().catch((err: unknown) => err);
        for (const [name, { reply }] of callsOf(false)) {
          fetchMock.mockClear();
          errorSpy.mockClear();
          const thrown = await failureOf(reply, answer);

          expect([name, thrown]).toMatchObject([name, { message: BROKEN_AGENT_ACTION_CONNECTION_MESSAGE, wasUnreachable: false }]);
          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(errorSpy.mock.calls).toEqual([[`[AgentClient] The connection broke before the reply to POST ${(thrown as AgentClientError).agentUrl}: ${(cause as Error).message}`]]);
        }
      });

      it.each([...GATEWAY, ...NOT_SENT])('sends an action once when %s', async (_label, answer) => {
        for (const [name, { reply }] of callsOf(false)) {
          fetchMock.mockClear();
          const thrown = await failureOf(reply, answer);

          expect([name, thrown]).toMatchObject([name, { name: 'AgentClientError' }]);
          expect((thrown as AgentClientError).message).not.toBe(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE);
          expect(fetchMock).toHaveBeenCalledTimes(1);
        }
      });

      it.each([...BROKEN, ...GATEWAY])('tries a read three times when %s', async (_label, answer) => {
        for (const [name, { reply }] of callsOf(true)) {
          fetchMock.mockClear();
          const thrown = await failureOf(reply, answer);

          expect([name, thrown]).toMatchObject([name, { name: 'AgentClientError' }]);
          expect((thrown as AgentClientError).message).not.toBe(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE);
          expect(fetchMock).toHaveBeenCalledTimes(3);
        }
      });

      it.each(NO_CONNECTION)('tries every call three times after %s, and keeps the text', async (code) => {
        for (const [name, { reply }] of Object.entries(CALLS)) {
          fetchMock.mockClear();
          const thrown = await failureOf(reply, failing(code, 'no connection'));

          expect([name, thrown]).toMatchObject([name, { message: 'Agent request failed: no connection', wasUnreachable: true }]);
          expect(fetchMock).toHaveBeenCalledTimes(3);
        }
      });

      it('signs a new token for every try', async () => {
        for (const [name, { reply }] of Object.entries(CALLS)) {
          fetchMock.mockClear();
          for (const token of ['first', 'second', 'third']) signer.mockResolvedValueOnce(token);
          await failureOf(reply, failing('ECONNREFUSED', 'no connection'));

          const sent = fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers.Authorization);
          expect([name, sent]).toEqual([name, ['Bearer first', 'Bearer second', 'Bearer third']]);
        }
      });

      const refuseToken = async () => agentResponse('Unauthorized', { status: 401 });

      it('sends every call once more with a new token when the agent refuses the first one', async () => {
        for (const [name, { reply }] of Object.entries(CALLS)) {
          fetchMock.mockReset();
          for (const token of ['expired', 'new']) signer.mockResolvedValueOnce(token);
          fetchMock.mockImplementationOnce(refuseToken);
          await failureOf(reply, async () => agentResponse('{}', { status: 409 }));

          const sent = fetchMock.mock.calls.map(([, init]) => (init as { headers: Record<string, string> }).headers.Authorization);
          expect([name, sent]).toEqual([name, ['Bearer expired', 'Bearer new']]);
        }
      });

      it('fails every call after the second refused token, without a wait', async () => {
        for (const [name, { reply }] of Object.entries(CALLS)) {
          fetchMock.mockClear();

          expect([name, await failureOf(reply, refuseToken)]).toMatchObject([name, { message: 'Agent returned 401: Unauthorized', statusCode: 401 }]);
          expect(fetchMock).toHaveBeenCalledTimes(2);
        }
        expect(timers.delays).toEqual([]);
      });

      it('sends a call once when a 401 did not come from the agent', async () => {
        for (const { reply } of Object.values(CALLS)) {
          fetchMock.mockClear();
          await failureOf(reply, async () => new Response('Unauthorized', { status: 401 }));
          expect(fetchMock).toHaveBeenCalledTimes(1);
        }
      });

      it.each([502, 503, 504])('says that a compose action may have run when the agent answers %i off its contract', async (status) => {
        expect(await failureOf(() => client.teardown('plex'), async () => agentResponse('{"status":"fail', { status })))
          .toMatchObject({ message: UNREADABLE_AGENT_ACTION_REPLY_MESSAGE, statusCode: status });
      });

      it('pins the words for a connection that broke during an action', () => {
        expect(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE).toBe(
          'The connection to the agent broke before it answered, so the action may or may not have run. Check the container or stack before trying again.',
        );
      });
    });

    it('accepts the answer of an agent that is about to restart itself, on a restart only', async () => {
      fetchMock.mockImplementation(async () => agentResponse('{"started":true}', { status: 202 }));

      await client.restartContainer('hlm-agent');
      expect(await client.stopContainer('hlm-agent').catch((err: unknown) => err)).toMatchObject({ message: UNREADABLE_AGENT_ACTION_REPLY_MESSAGE });
    });

    it.each([UNREADABLE_AGENT_ACTION_REPLY_MESSAGE, BROKEN_AGENT_ACTION_CONNECTION_MESSAGE])('fits the deploy toast whole: %s', (message) => {
      expect(failedDeployReason(message, 'nas01')).toBe(message);
    });
  });

  // The bodies agent v0.3.0 sends. It does not send the identity header.
  describe.each<[string, object]>([
    ['an agent on v0.3.0', {}],
    ['a newer agent that sends more fields', { extra: { nested: [1] } }],
  ])('replies of %s', (_label, extra) => {
    const answer = (body: object) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ...body, ...extra })));

    it('are accepted', async () => {
      answer({ stacks: [{ name: 'plex', hasComposeFile: true, composeHash: 'h', ...extra }] });
      expect(await client.getStackInventory()).toEqual({ stacks: [{ name: 'plex', hasComposeFile: true, composeHash: 'h' }], errors: [] });
      answer({ stack: 'plex', composeContent: 'services: {}', composeHash: 'h' });
      expect(await client.getStackCompose('plex')).toEqual({ stack: 'plex', composeContent: 'services: {}', composeHash: 'h' });
      answer({ status: 'success', stdout: 'up', stderr: '' });
      expect(await client.start({ stack: 'plex', scope: 'stack' })).toEqual({ success: true, logs: 'up' });
      answer({ status: 'success' });
      await client.stopContainer('abc');
    });
  });
});

describe('AgentClient following a streamed run', () => {
  const encoder = new TextEncoder();
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const HEARTBEAT = ':\n\n';
  const START = frame('start', { v: 1, runId: 'r', action: 'deploy', stack: 'plex' });
  const line = (text: string, stream = 'stdout') => frame('line', { seq: 1, stream, text });
  const result = (fields: Record<string, unknown> = {}) =>
    frame('result', { seq: 2, status: 'success', exitCode: 0, timedOut: false, droppedLines: 0, droppedBytes: 0, ...fields });

  let fetchMock: ReturnType<typeof mock>;
  let client: AgentClient;
  let errorSpy: ReturnType<typeof spyOn<typeof console, 'error'>>;

  beforeEach(() => {
    fetchMock = mock();
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    client = new AgentClient({
      agentUrl: 'http://agent:9090', signer: async () => 'jwt', timeoutMs: 5_000, fetchFn: fetchMock as unknown as typeof fetch, caCertPem: null,
    });
  });

  afterEach(() => { errorSpy.mockRestore(); });

  function answer(...chunks: string[]): void {
    fetchMock.mockResolvedValueOnce(agentResponse(chunkedBody(chunks.map((chunk) => encoder.encode(chunk))).body, { headers: { 'Content-Type': 'text/event-stream' } }));
  }

  function requestHeaders(): Headers {
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    return new Headers(init.headers);
  }

  const payload = { stack: 'plex', composeContent: 'x', envContent: '', envFileCheck, action: 'deploy' as const };

  it.each([
    ['deploy', () => client.deploy(payload)],
    ['update', () => client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck })],
    ['teardown', () => client.teardown('plex')],
  ] as const)('%s asks for a stream and returns its lines in the order they came', async (_name, run) => {
    answer(START, HEARTBEAT, line('Image plex Pulled'), line('a warning', 'stderr'), result());
    expect(await run()).toEqual({ success: true, logs: 'Image plex Pulled\na warning', exitCode: 0 });
    expect(requestHeaders().get('Accept')).toBe('text/event-stream');
  });

  it.each([
    ['deploy', (onEvent: ComposeRunListener) => client.deploy(payload, onEvent)],
    ['update', (onEvent: ComposeRunListener) => client.update({ stack: 'plex', composeContent: 'x', envContent: '', envFileCheck }, onEvent)],
    ['teardown', (onEvent: ComposeRunListener) => client.teardown('plex', onEvent)],
  ] as const)('%s passes on what the run reports, and skips a frame it cannot read', async (_name, run) => {
    const progress = { seq: 3, images: [], containers: [{ name: 'web', state: 'started', sinceMs: 5 }] };
    answer(START, frame('cancel', { seq: 1, state: 'possible' }), frame('cancel', { seq: 2, state: 'maybe' }), frame('phase', { seq: 1, phase: 'up' }), frame('progress', progress), frame('progress', { seq: 4 }), frame('from_the_future', {}), line('done'), result());
    const events: ComposeRunEvent[] = [];
    await run((event) => { events.push(event); });
    expect(events.map(({ event }) => event)).toEqual(['start', 'cancel', 'phase', 'progress', 'line']);
    expect(events[3].data).toEqual(progress as ComposeProgressFrame);
  });

  it.each([
    [undefined, 'Cancelled. Your containers were not changed.'],
    ['postgres', 'Cancelled while postgres was waiting for its health check. Some containers may be off. Deploy again to finish.'],
  ])('a cancelled deploy ends with what it waited for: %p', async (waitedFor, lastLine) => {
    answer(START, line('Image plex Pulling'), result({ status: 'cancelled', exitCode: 130, ...(waitedFor ? { waitedFor } : {}) }));
    expect(await client.deploy(payload)).toEqual({ success: false, cancelled: true, logs: `Image plex Pulling\n${lastLine}`, exitCode: 130 });
  });

  it('restart asks for plain JSON', async () => {
    fetchMock.mockResolvedValueOnce(agentResponse(JSON.stringify({ status: 'success', stdout: '', stderr: '' })));
    await client.restart({ stack: 'plex', scope: 'stack' });
    expect(requestHeaders().get('Accept')).toBeNull();
  });

  it.each([
    ['the last line of compose', [line('manifest unknown', 'stderr')], { exitCode: 1 }, 'manifest unknown'],
    ['the time limit of an agent 0.4.0', [line('Pulling')], { exitCode: 137, timedOut: true, timeoutMs: 300_000 }, 'Pulling\nProcess timed out after 300s.'],
    ['a compose that could not start', [], { exitCode: null, code: 'compose_spawn_failed', detail: 'no such file' }, 'Failed to execute docker compose: no such file'],
    ['a code from a newer agent', [], { exitCode: 1, code: 'from_the_future', detail: 'the reason' }, 'the reason'],
    ['no reason at all', [], { exitCode: 3 }, 'docker compose exited with code 3'],
  ])('a failure ends with %s', async (_name, lines, fields, logs) => {
    answer(START, ...lines, result({ status: 'failed', ...fields }));
    expect(await client.deploy(payload)).toEqual({ success: false, logs, exitCode: fields.exitCode });
  });

  it('puts the end of a run that said too much after a note on what is missing', async () => {
    const tail = ['b', 'c'].map((text) => ({ stream: 'stdout', text }));
    answer(line('a'), result({ droppedLines: 5, droppedBytes: 5, tail }));
    expect((await client.deploy(payload)).logs).toBe('a\n[... 3 lines omitted ...]\nb\nc');
  });

  it('has no time limit once the stream is open', async () => {
    const limit = new AbortController();
    const timeoutSpy = spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    try {
      fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
        // With nothing buffered ahead, `pull` runs only once the client reads the stream.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(new Error('ended by the time limit')));
          },
          pull(controller) {
            limit.abort();
            if (!init.signal?.aborted) controller.enqueue(encoder.encode(result()));
          },
        }, { highWaterMark: 0 });
        return Promise.resolve(agentResponse(body, { headers: { 'Content-Type': 'text/event-stream' } }));
      });
      expect((await client.deploy(payload)).success).toBe(true);
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('gives up on a stream that says nothing for a minute, and waits as long as heartbeats come', async () => {
    jest.useFakeTimers();
    try {
      let push: (text: string) => void = () => undefined;
      const opened = Promise.withResolvers<null>();
      fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            push = (text) => controller.enqueue(encoder.encode(text));
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
            opened.resolve(null);
          },
        });
        return agentResponse(body, { headers: { 'Content-Type': 'text/event-stream' } });
      });
      let settled = false;
      const run = client.deploy(payload).catch((err: unknown) => err).finally(() => { settled = true; });
      await opened.promise;
      const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
      for (let seconds = 0; seconds < 1200; seconds += 5) {
        push(HEARTBEAT);
        await settle();
        jest.advanceTimersByTime(5_000);
      }
      await settle();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(65_000);
      const err = await run;
      expect(err).toBeInstanceOf(AgentClientError);
      expect((err as AgentClientError).message).toBe(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE);
      expect(errorSpy.mock.calls.join('\n')).toContain('nothing arrived for 60 seconds');
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a stream that ends without a result as a broken connection and does not send the deploy again', async () => {
    answer(START, line('Pulling'));
    const err = await client.deploy(payload).catch((e: unknown) => e);
    expect((err as AgentClientError).message).toBe(BROKEN_AGENT_ACTION_CONNECTION_MESSAGE);
    expect((err as AgentClientError).wasUnreachable).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a result it cannot read as unreadable', async () => {
    answer(frame('result', { status: 'maybe' }));
    const err = await client.deploy(payload).catch((e: unknown) => e);
    expect((err as AgentClientError).message).toBe(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE);
  });
});
