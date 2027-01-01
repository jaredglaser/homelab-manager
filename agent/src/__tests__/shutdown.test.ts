import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAgent, type RunningAgent } from '../lib/test/start-agent';
import { waitForCondition } from '../lib/test/wait-for-condition';

let dir = '';
let agent: RunningAgent;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-shutdown-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // `docker compose up` runs until the test writes to the pipe.
  spawnSync('mkfifo', [join(dir, 'finish')]);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$*" in *" up "*) touch "${dir}/started"; cat "${dir}/finish" ;; esac
`, { mode: 0o755 });
  agent = await startAgent({ PATH: `${bin}:${process.env.PATH ?? ''}`, STACKS_DIR: join(dir, 'stacks'), TMPDIR: dir });
});

afterEach(async () => {
  agent.process.kill('SIGKILL');
  await agent.process.exited;
  rmSync(dir, { recursive: true, force: true });
});

describe('stopping the agent', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('exits with code 0 on %s while a stream is open', async (signal) => {
    const stream = await Bun.fetch(`${agent.url}/containers/events`, { headers: { Authorization: agent.authorization } });
    expect(stream.status).toBe(200);
    agent.process.kill(signal);
    expect(await agent.process.exited).toBe(0);
  });

  it.each([
    ['application/json', '"status":"success"'],
    ['text/event-stream', 'event: result'],
  ])('finishes a running deploy and sends its result as %s first, and refuses a new one', async (accept, result) => {
    const deploy = async (stack: string) => {
      const response = await Bun.fetch(`${agent.url}/stacks/deploy`, {
        method: 'POST',
        headers: { Authorization: agent.authorization, Accept: accept },
        body: JSON.stringify({ stack, composeContent: 'services: {}' }),
      });
      return await response.text();
    };
    const answer = deploy('web');
    await waitForCondition(() => existsSync(join(dir, 'started')));

    agent.process.kill('SIGTERM');
    await waitForCondition(() => agent.output().includes('Stopping after the running action'));
    expect(agent.process.exitCode).toBeNull();
    const refusal = await deploy('late').catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'ECONNREFUSED' });
    expect(existsSync(join(dir, 'stacks', 'late'))).toBe(false);

    writeFileSync(join(dir, 'finish'), 'Container web Started\n');
    expect(await answer).toContain(result);
    expect(await agent.process.exited).toBe(0);
  });
});
