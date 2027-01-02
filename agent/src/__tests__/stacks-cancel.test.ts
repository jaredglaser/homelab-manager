import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { handleStackCancel, handleStackDeploy, handleStackTeardown, handleStackUpdate } from '../routes/stacks';
import { ComposeRunRegistry, type ComposeRun, type SpawnFn } from '../lib/compose-run';
import { ControlledProcess, finishedProcess } from '../lib/test/fake-process';
import { bounded, parseEventFrames } from '../lib/test/sse-test-utils';
import { waitForCondition } from '../lib/test/wait-for-condition';

const DIR = join(import.meta.dir, '../../.test-stacks-cancel');

beforeAll(() => {
  console.error = mock(() => undefined);
});

beforeEach(() => {
  mkdirSync(DIR, { recursive: true });
});

afterEach(() => {
  rmSync(DIR, { recursive: true, force: true });
});

interface FakeDocker {
  runningBefore?: string | null;
  created?: string;
  /** The containers that each `docker start` gets to start. */
  starts?: string[][];
  config?: object;
}

const CONFIG = { name: 'app', services: { db: {}, migrate: {}, app: { depends_on: { db: { condition: 'service_healthy' }, migrate: { condition: 'service_completed_successfully' } } } } };

/** Answers every short command, and leaves the download and the start of the stack to the test. */
function fakeDocker({ runningBefore = '', created = '', starts = [], config = CONFIG }: FakeDocker = {}) {
  const commands: string[] = [];
  const pull = new ControlledProcess();
  const up = new ControlledProcess();
  const spawn = ({ cmd }: { cmd: string[] }) => {
    const isCompose = cmd[1] === 'compose';
    const name = isCompose ? `compose ${['config', 'pull', 'up', 'ps', 'down'].find((part) => cmd.includes(part)) ?? ''}` : cmd[1];
    commands.push(name === 'start' ? `start ${cmd.slice(2).join(' ')}` : name);
    switch (name) {
      case 'compose config': return finishedProcess({ stdout: [JSON.stringify(config)] });
      case 'compose pull': return pull;
      case 'compose up': return up;
      case 'compose down': return up;
      case 'compose ps': return finishedProcess({ stdout: [cmd.includes('exited') || !cmd.includes('--format') ? created : ''] });
      case 'ps': return runningBefore === null ? finishedProcess({ exitCode: 1 }) : finishedProcess({ stdout: [runningBefore] });
      case 'start': {
        const started = starts.shift() ?? [];
        return finishedProcess({ stdout: [started.join('\n')], exitCode: started.length === cmd.length - 2 ? 0 : 1 });
      }
      case 'image': return finishedProcess({ stderr: ['No such image: mine/shop:1'], exitCode: 1 });
      default: throw new Error(`unexpected command: ${cmd.join(' ')}`);
    }
  };
  return { commands, pull, up, spawn: spawn as unknown as SpawnFn };
}

const item = (id: string, status: string, text: string) => `${JSON.stringify({ id, status, text })}\n`;
const DB_WAITS = item('Container app-db-1', 'Working', 'Waiting');

class TrackedRegistry extends ComposeRunRegistry {
  run!: ComposeRun;
  override create(...args: Parameters<ComposeRunRegistry['create']>): ComposeRun {
    this.run = super.create(...args);
    return this.run;
  }
}

const HANDLERS = { deploy: handleStackDeploy, update: handleStackUpdate };

async function start(docker: ReturnType<typeof fakeDocker>, action: keyof typeof HANDLERS = 'deploy', body: object = {}) {
  const registry = new TrackedRegistry();
  const request = new Request('http://localhost/stacks', {
    method: 'POST',
    headers: { Accept: 'text/event-stream' },
    body: JSON.stringify({ stack: 'app', composeContent: 'services: {}', ...body }),
  });
  const response = await HANDLERS[action](request, DIR, docker.spawn, registry);
  const text = response.text();
  const states: string[] = [];
  registry.run.subscribe((frame) => { if (frame.event === 'cancel') states.push(frame.data.state); });
  return {
    states,
    cancel: async () => {
      const answer = await handleStackCancel(new Request('http://localhost/stacks/cancel', { method: 'POST', body: JSON.stringify({ runId: registry.run.runId }) }), registry);
      return ((await answer.json()) as { outcome: string }).outcome;
    },
    frames: async () => parseEventFrames(await bounded(text, 'the event stream')),
    ran: (command: string) => waitForCondition(() => docker.commands.includes(command)),
    isNow: (state: string) => waitForCondition(() => states.at(-1) === state),
  };
}

type Started = Awaited<ReturnType<typeof start>>;

async function reachUp(docker: ReturnType<typeof fakeDocker>, run: Started): Promise<void> {
  await run.ran('compose pull');
  docker.pull.exit(0);
  await run.ran('compose up');
}

const result = async (run: Started) => (await run.frames()).at(-1)?.data;
const logged = async (run: Started) => (await run.frames()).filter((frame) => frame.event === 'line').map((frame) => frame.data.text);

describe('cancel during a download', () => {
  test.each(['deploy', 'update'] as const)('ends the download of a %s and touches no container', async (action) => {
    const docker = fakeDocker();
    const run = await start(docker, action);
    await run.ran('compose pull');
    expect(await run.cancel()).toBe('cancelling');
    const end = await result(run);
    expect(end).toMatchObject({ status: 'cancelled', exitCode: null });
    expect(end).not.toHaveProperty('waitedFor');
    expect(docker.pull.killed).toBe(1);
    expect(docker.commands).toEqual(['compose config', 'compose config', 'compose pull']);
  });

  test('is not taken for a missing image when it ends the download of a service with a build', async () => {
    const docker = fakeDocker({ config: { name: 'app', services: { shop: { image: 'mine/shop:1', build: {} } } } });
    const run = await start(docker);
    await run.ran('compose pull');
    expect(await run.cancel()).toBe('cancelling');
    expect(await result(run)).toMatchObject({ status: 'cancelled' });
    expect(await logged(run)).toEqual([]);
    expect(docker.commands).not.toContain('compose up');
  });

  test('still counts when the download ends at the same moment', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await run.ran('compose pull');
    docker.pull.kill = () => { docker.pull.exit(0); };
    expect(await run.cancel()).toBe('cancelling');
    expect(await result(run)).toMatchObject({ status: 'cancelled' });
    expect(docker.commands).not.toContain('compose up');
  });

  test('can be asked for twice', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await run.ran('compose pull');
    expect(await Promise.all([run.cancel(), run.cancel()])).toEqual(['cancelling', 'cancelling']);
  });
});

describe('cancel while the stack starts', () => {
  test('is refused while a container is being replaced, and the deploy goes on', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', item('Container app-db-1', 'Working', 'Recreate'));
    await run.isNow('replacing');
    expect(await run.cancel()).toBe('replacing');
    docker.up.exit(0);
    expect(await result(run)).toMatchObject({ status: 'success' });
    expect(docker.up.killed).toBe(0);
  });

  test('is possible only while nothing but a health check is left to wait for', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', item('Container app-web-1', 'Working', 'Starting') + DB_WAITS);
    expect(await run.cancel()).toBe('starting');
    docker.up.write('stderr', item('Container app-web-1', 'Done', 'Started'));
    await run.isNow('possible');
    docker.up.write('stderr', item('Container app-db-1', 'Done', 'Healthy') + item('Container app-app-1', 'Working', 'Starting'));
    await run.isNow('starting');
    expect(await run.cancel()).toBe('starting');
    docker.up.exit(0);
    await run.frames();
    expect(run.states).toEqual(['starting', 'possible', 'starting']);
  });

  test('starts the replaced containers that ran before, by name or by service, and no others', async () => {
    const docker = fakeDocker({
      runningBefore: 'app-db-1 app/db\nold-name app/renamed\nfixed /\n',
      created: 'new-name app/renamed\nfixed app/other\napp-new-1 app/new\n',
      starts: [['new-name', 'fixed']],
    });
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS);
    await run.isNow('possible');
    expect(await run.cancel()).toBe('cancelling');
    expect(await result(run)).toMatchObject({ status: 'cancelled', waitedFor: 'db' });
    expect(docker.up.killed).toBe(1);
    expect(docker.commands.slice(-3)).toEqual(['compose up', 'compose ps', 'start new-name fixed']);
    expect(await logged(run)).toEqual(['Container app-db-1 Waiting', 'Container new-name Started', 'Container fixed Started']);
  });

  test('tries a container again that needs the network of one after it, and gives up when none starts', async () => {
    const docker = fakeDocker({ runningBefore: 'a app/a\nb app/b\nc app/c', created: 'a app/a\nb app/b\nc app/c\n', starts: [['b'], ['a'], []] });
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS);
    await run.isNow('possible');
    await run.cancel();
    expect(await result(run)).toMatchObject({ status: 'cancelled' });
    expect(docker.commands.filter((command) => command.startsWith('start'))).toEqual(['start a b c', 'start a c', 'start c']);
    expect((await logged(run)).at(-1)).toBe('These containers could not be started again: c');
  });

  test('looks for the running containers before a forced recreate removes any', async () => {
    const docker = fakeDocker();
    const run = await start(docker, 'deploy', { forceRecreate: true });
    await reachUp(docker, run);
    docker.up.exit(0);
    await run.frames();
    expect(docker.commands).toEqual(['compose config', 'compose config', 'compose pull', 'ps', 'compose config', 'compose up', 'compose ps']);
  });

  test('is refused while a container that runs once has to finish', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS + item('Container app-migrate-1', 'Working', 'Waiting'));
    await run.isNow('must_finish');
    expect(await run.cancel()).toBe('must_finish');
    docker.up.write('stderr', item('Container app-migrate-1', 'Done', 'Exited'));
    await run.isNow('possible');
    docker.up.exit(0);
    await run.frames();
  });

  test.each([
    ['is refused while the migration of a replaced app has not run yet', 'app-app-1 app/app', 'Recreated', 'must_finish'],
    ['is possible while the migration of an app that did not run before has not run yet', '', 'Created', 'possible'],
    ['is possible while an app that keeps running has its migration ahead', 'app-app-1 app/app', 'Running', 'possible'],
  ])('%s', async (_what, runningBefore, app, state) => {
    const docker = fakeDocker({ runningBefore });
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', item('Container app-app-1', 'Done', app) + DB_WAITS);
    await run.isNow(state);
    docker.up.exit(0);
    await run.frames();
  });

  test('is refused while it waits for a container of an unknown service', async () => {
    const docker = fakeDocker({ config: { name: 'app', services: {} } });
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS);
    expect(await run.cancel()).toBe('starting');
    docker.up.exit(0);
    await run.frames();
  });

  test('stays impossible when Docker does not say what ran before', async () => {
    const docker = fakeDocker({ runningBefore: null });
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS);
    expect(await run.cancel()).toBe('starting');
    docker.up.exit(0);
    await run.frames();
    expect(run.states).toEqual(['starting']);
  });

  test('comes too late when the start ends well at the same moment', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.write('stderr', DB_WAITS);
    await run.isNow('possible');
    docker.up.kill = () => { docker.up.exit(0); };
    await run.cancel();
    expect(await result(run)).toMatchObject({ status: 'success' });
  });
});

describe('POST /stacks/cancel', () => {
  const post = (body: string) => handleStackCancel(new Request('http://localhost/stacks/cancel', { method: 'POST', body }), new ComposeRunRegistry());

  test('answers ended for a run that is over', async () => {
    const docker = fakeDocker();
    const run = await start(docker);
    await reachUp(docker, run);
    docker.up.exit(0);
    await run.frames();
    expect(await run.cancel()).toBe('ended');
  });

  test('answers ended for a run it does not know', async () => {
    expect(await (await post('{"runId":"gone"}')).json()).toEqual({ outcome: 'ended' });
  });

  test.each(['not json', '{}'])('refuses the body %s', async (body) => {
    expect((await post(body)).status).toBe(400);
  });

  test('a teardown can never be cancelled', async () => {
    mkdirSync(join(DIR, 'app'));
    await Bun.write(join(DIR, 'app', 'docker-compose.yml'), 'services: {}');
    const docker = fakeDocker();
    const registry = new TrackedRegistry();
    const response = await handleStackTeardown(new Request('http://x', { method: 'POST', headers: { Accept: 'text/event-stream' }, body: '{"stack":"app"}' }), DIR, docker.spawn, registry);
    await waitForCondition(() => docker.commands.includes('compose down'));
    expect(registry.run.requestCancel()).toBe('starting');
    docker.up.exit(0);
    expect(await bounded(response.text())).not.toContain('event: cancel');
  });
});
