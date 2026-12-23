import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type Dockerode from 'dockerode';
import { subscribe, _resetBroadcasterForTesting, type BroadcasterEvent } from '../docker-events-broadcaster';
import { waitForCondition } from '../test/wait-for-condition';

/** A Docker with containers that can come and go, and reads that can be held open or made to fail. */
class FakeDocker {
  readonly containers = new Set<string>();
  readonly streams: EventEmitter[] = [];
  readonly reads: string[] = [];
  readonly failNext = new Map<string, number>();
  private readonly held = new Map<string, Promise<unknown>>();

  hold(read: string): () => void {
    let release!: () => void;
    this.held.set(read, new Promise<void>((resolve) => { release = resolve; }));
    return release;
  }

  emit(action: string, id: string): void {
    this.streams.at(-1)?.emit('data', Buffer.from(JSON.stringify({ Type: 'container', Action: action, Actor: { ID: id } }) + '\n'));
  }

  /** Docker answers from the state at the time of the request, so a held read returns what was true then. */
  private async read<T>(name: string, answer: () => T): Promise<T> {
    this.reads.push(name);
    const result = answer();
    await this.held.get(name);
    const failures = this.failNext.get(name) ?? 0;
    this.failNext.set(name, failures - 1);
    if (failures > 0) throw new Error(`${name} failed`);
    return result;
  }

  readonly client = {
    getEvents: () => {
      const stream = new EventEmitter();
      this.streams.push(stream);
      return Promise.resolve(stream);
    },
    listContainers: () => this.read('list', () => [...this.containers].map((Id) => ({ Id, Names: [`/${Id}`], State: 'running', Labels: {} }))),
    getContainer: (id: string) => ({
      inspect: () => this.read(`container ${id}`, () => ({ Id: id, Name: `/${id}`, Image: `image of ${id}`, State: { Status: 'running' } })),
    }),
    getImage: (ref: string) => ({ inspect: () => this.read(ref, () => ({ RepoDigests: [] })) }),
  } as unknown as Dockerode;
}

describe('Docker changes while the agent reads Docker', () => {
  let docker: FakeDocker;
  let received: BroadcasterEvent[];
  let consoleSpies: { mockRestore: () => void }[];

  beforeEach(() => {
    _resetBroadcasterForTesting();
    docker = new FakeDocker();
    received = [];
    consoleSpies = [spyOn(console, 'error').mockReturnValue(undefined), spyOn(console, 'debug').mockReturnValue(undefined)];
  });

  afterEach(() => {
    _resetBroadcasterForTesting();
    for (const spy of consoleSpies) spy.mockRestore();
  });

  const subscribeToDocker = () => subscribe(docker.client, (event) => received.push(event));

  const idsOf = (event: BroadcasterEvent | undefined) =>
    event?.op === 'init' ? event.containers.map((c) => c.Id).sort((a, b) => a.localeCompare(b)) : event?.op;

  async function currentIds() {
    const events: BroadcasterEvent[] = [];
    await subscribe(docker.client, (event) => events.push(event));
    return idsOf(events[0]);
  }

  /** Loses the events stream and returns the reconnect timers, which the test fires itself. */
  function loseStream() {
    const timers: { fire: () => Promise<void>; delay: number }[] = [];
    const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((fire: () => Promise<void>, delay: number) => {
      timers.push({ fire, delay });
      return 0;
    }) as unknown as typeof setTimeout);
    docker.streams.at(-1)?.emit('error', new Error('connection reset'));
    return { timers, restore: () => { spy.mockRestore(); } };
  }

  test.each([['container', 'c1'], ['image of', 'c2']])('a container removed while the agent inspects the %s %s stays gone', async (kind, id) => {
    const slowRead = `${kind} ${id}`;
    docker.containers.add('kept');
    await subscribeToDocker();
    const release = docker.hold(slowRead);
    docker.emit('start', id);
    await waitForCondition(() => docker.reads.includes(slowRead));

    docker.emit('destroy', id);
    release();
    docker.emit('start', 'after');
    await waitForCondition(() => received.some((e) => e.op === 'upsert' && e.container.Id === 'after'));

    expect(received.map((e) => e.op)).toEqual(['init', 'destroy', 'upsert']);
    expect(await currentIds()).toEqual(['after', 'kept']);
  });

  test('a container removed or started while a reconnect lists is right in the list that follows', async () => {
    docker.containers.add('kept').add('removed');
    await subscribeToDocker();
    const lost = loseStream();
    lost.restore();
    const release = docker.hold('list');
    const reconnected = lost.timers[0].fire();
    await waitForCondition(() => docker.reads.filter((r) => r === 'list').length === 2);

    docker.emit('destroy', 'removed');
    docker.emit('start', 'started');
    await waitForCondition(() => received.at(-1)?.op === 'upsert');
    release();
    await reconnected;

    expect(idsOf(received.at(-1))).toEqual(['kept', 'started']);
  });

  test('a reconnect whose list fails tries again until a container that started in between appears', async () => {
    docker.containers.add('kept');
    await subscribeToDocker();
    docker.containers.add('started');
    docker.failNext.set('list', 2);

    const { timers, restore } = loseStream();
    for (let attempt = 0; attempt < 3; attempt++) await timers[attempt].fire();
    restore();

    expect(timers.map((t) => t.delay)).toEqual([500, 1000, 2000]);
    expect(received.map(idsOf)).toEqual([['kept'], ['kept', 'started']]);
  });

  test('a first list that fails is read again', async () => {
    docker.containers.add('kept');
    docker.failNext.set('list', 1);
    const { timers, restore } = loseStream();
    await subscribeToDocker();
    await timers[0].fire();
    restore();

    expect(received.map(idsOf)).toEqual([[], ['kept']]);
  });
});
