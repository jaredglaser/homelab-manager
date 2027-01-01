import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { startAgent, type RunningAgent } from '../lib/test/start-agent';
import { AGENT_IDENTITY_HEADER } from '../types';

const VERSION = '7.7.7-test';

let agent: RunningAgent;

beforeAll(async () => {
  agent = await startAgent({ PATH: process.env.PATH ?? '', AGENT_VERSION: VERSION });
});

afterAll(() => {
  agent.process.kill();
});

const authed = () => ({ headers: { Authorization: agent.authorization } });

describe('the real agent entrypoint', () => {
  it('stamps the health, auth failure and not-found responses', async () => {
    const health = await Bun.fetch(`${agent.url}/health`);
    const unauthorized = await Bun.fetch(`${agent.url}/info`);
    const missing = await Bun.fetch(`${agent.url}/no-such-route`, authed());
    expect([health.status, unauthorized.status, missing.status]).toEqual([503, 401, 404]);
    for (const response of [health, unauthorized, missing]) {
      expect(response.headers.get(AGENT_IDENTITY_HEADER)).toBe('1');
      expect([...response.headers.values()].join('\n')).not.toContain(VERSION);
    }
  });

  it('stamps an SSE stream before its first frame', async () => {
    const response = await Bun.fetch(`${agent.url}/containers/events`, authed());
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get(AGENT_IDENTITY_HEADER)).toBe('1');
    await response.body?.cancel();
  });
});
