import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type Dockerode from 'dockerode';
import { subscribe, _resetBroadcasterForTesting, type BroadcasterEvent } from '../docker-events-broadcaster';
import { waitForCondition } from '../test/wait-for-condition';

/** A Docker with containers that can come and go, and reads that can be held open or made to fail. */
class FakeDocker {
  readonly containers = new Set<string>();
  readonly streams: EventEmitter[] = [];
  private eventTypes: string[] = [];
  readonly reads: string[] = [];
  readonly failNext = new Map<string, number>();
  containerState = 'running';
  repoDigests: string[] = [];
  private readonly held = new Map<string, Promise<unknown>>();

  hold(read: string): () => void {
    let release!: () => void;
    this.held.set(read, new Promise<void>((resolve) => { release = resolve; }));
    return release;
  }

  emit(action: string, id: string, type = 'container'): void {
    if (!this.eventTypes.includes(type)) return;
    this.streams.at(-1)?.emit('data', Buffer.from(JSON.stringify({ Type: type, Action: action, Actor: { ID: id } }) + '\n'));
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
    getEvents: ({ filters }: { filters: { type: string[] } }) => {
      this.eventTypes = filters.type;
      const stream = new EventEmitter();
      this.streams.push(stream);
      return Promise.resolve(stream);
    },
    listContainers: () => this.read('list', () => [...this.containers].map((Id) => ({ Id, Names: [`/${Id}`], State: 'running', Labels: {} }))),
    getContainer: (id: string) => ({
      inspect: () => this.read(`container ${id}`, () => ({ Id: id, Name: `/${id}`, Image: `image of ${id}`, Config: { Image: 'app:1' }, State: { Status: this.containerState } })),
    }),
    getImage: (ref: string) => ({ inspect: () => this.read(ref, () => ({ RepoDigests: this.repoDigests })) }),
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

  async function currentState() {
    const events: BroadcasterEvent[] = [];
    await subscribe(docker.client, (event) => events.push(event));
    return events[0];
  }

  const currentIds = async () => idsOf(await currentState());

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

  test('nothing is sent until a first list that fails has been read', async () => {
    docker.containers.add('kept');
    docker.failNext.set('list', 2);
    const { timers, restore } = loseStream();
    await subscribeToDocker();
    await subscribeToDocker();
    expect(received).toEqual([]);

    await timers[0].fire();
    expect(received).toEqual([]);
    await timers[1].fire();
    restore();
    expect(received.map(idsOf)).toEqual([['kept'], ['kept']]);
  });

  test.each(['before', 'after'])('an inspect that began before a lost stream and ends %s the new list ends does not bring its container back', async (when) => {
    docker.containers.add('kept');
    await subscribeToDocker();
    const releaseInspect = docker.hold('container slow');
    docker.emit('start', 'slow');
    await waitForCondition(() => docker.reads.includes('container slow'));

    const { timers, restore } = loseStream();
    restore();
    const releaseList = docker.hold('list');
    const reconnected = timers[0].fire();
    await waitForCondition(() => docker.reads.filter((r) => r === 'list').length === 2);
    if (when === 'before') {
      releaseInspect();
      await waitForCondition(() => received.at(-1)?.op === 'upsert');
    }
    releaseList();
    await reconnected;
    expect(idsOf(received.at(-1))).toEqual(['kept']);

    releaseInspect();
    docker.emit('start', 'after');
    await waitForCondition(() => received.at(-1)?.op === 'upsert');
    expect(await currentIds()).toEqual(['after', 'kept']);
  });

  test.each([
    { seen: 'known before the reconnect', name: 'known' },
    { seen: 'first seen in the new list', name: 'listed' },
    { seen: 'changed while the list is read', name: 'changed' },
  ])('an image pulled while a reconnect lists keeps its new digest for a container $seen', async ({ name }) => {
    if (name !== 'listed') docker.containers.add(name);
    docker.containers.add('slow');
    await subscribeToDocker();
    docker.containers.add(name);
    const lost = loseStream();
    lost.restore();
    const releaseList = docker.hold('container slow');
    const imageReads = () => docker.reads.filter((r) => r === `image of ${name}`).length;
    const readsBefore = imageReads();
    const reconnected = lost.timers[0].fire();
    await waitForCondition(() => imageReads() > readsBefore);
    if (name === 'changed') {
      docker.emit('die', name);
      await waitForCondition(() => received.at(-1)?.op === 'upsert');
    }

    docker.repoDigests = ['app@sha256:pulled'];
    const readsBeforePull = imageReads();
    docker.emit('pull', 'app:1', 'image');
    await waitForCondition(() => imageReads() > readsBeforePull);
    releaseList();
    await reconnected;

    for (const list of [received.at(-1), await currentState()]) {
      const container = list?.op === 'init' ? list.containers.find((c) => c.Id === name) : undefined;
      expect(container?.imageDigest).toBe('sha256:pulled');
    }
  });

  test('an image read that began before a lost connection does not undo a push that the new list has seen', async () => {
    await subscribeToDocker();
    const releaseOldRead = docker.hold('image of late');
    docker.containers.add('late');
    docker.emit('start', 'late');
    await waitForCondition(() => docker.reads.includes('image of late'));

    const lost = loseStream();
    lost.restore();
    docker.repoDigests = ['app@sha256:pushed'];
    docker.hold('image of late')();
    await lost.timers[0].fire();
    releaseOldRead();
    docker.emit('start', 'after');
    await waitForCondition(() => received.some((e) => e.op === 'upsert' && e.container.Id === 'after'));
    docker.emit('die', 'late');
    await waitForCondition(() => received.some((e) => e.op === 'upsert' && e.container.Id === 'late'));

    expect(received.at(-1)).toMatchObject({ container: { Id: 'late', imageDigest: 'sha256:pushed' } });
  });

  test('a failed inspect does not discard the result of the inspect before it', async () => {
    await subscribeToDocker();
    const releaseCreate = docker.hold('image of web');
    docker.emit('create', 'web');
    await waitForCondition(() => docker.reads.includes('image of web'));

    docker.failNext.set('container web', 1);
    docker.emit('start', 'web');
    await waitForCondition(() => docker.failNext.get('container web') === 0);
    releaseCreate();
    await waitForCondition(() => received.at(-1)?.op === 'upsert');
    expect(await currentIds()).toEqual(['web']);
  });

  test('the newest event of a container wins when an older inspect ends last', async () => {
    await subscribeToDocker();
    docker.containerState = 'exited';
    const releaseDie = docker.hold('container web');
    docker.emit('die', 'web');
    await waitForCondition(() => docker.reads.includes('container web'));

    docker.containerState = 'running';
    docker.hold('container web')();
    docker.emit('start', 'web');
    await waitForCondition(() => received.at(-1)?.op === 'upsert');
    releaseDie();
    docker.emit('start', 'after');
    await waitForCondition(() => received.some((e) => e.op === 'upsert' && e.container.Id === 'after'));

    const states = received.flatMap((e) => (e.op === 'upsert' && e.container.Id === 'web' ? [e.container.State] : []));
    expect(states).toEqual(['running']);
  });
});
