import { describe, expect, test } from 'bun:test';
import { ComposeProgress } from '../compose-progress';
import { RunProgress } from '../run-progress';

const MB = 1_000_000;

/** Drives a run the way Docker reports it, with a clock that only the test moves. */
function start() {
  let now = 1000;
  const run = new RunProgress(() => undefined, () => now);
  let command: ComposeProgress;
  const newTry = () => {
    command = new ComposeProgress(() => now);
    command.watcher = run;
    run.newTry();
  };
  newTry();
  const send = (event: Record<string, unknown>) => { command.read(JSON.stringify({ status: 'Working', ...event })); };
  return {
    run,
    newTry,
    wait: (ms: number) => { now += ms; },
    image: (name: string, text: string, status = 'Working') => send({ id: `Image ${name}`, text, status }),
    layer: (image: string, id: string, text: string, current = 0, total = 0) =>
      send({ id, parent_id: `Image ${image}`, text, current, total, status: /complete|exists/.test(text) ? 'Done' : 'Working' }),
    container: (name: string, text: string, status = 'Working') => send({ id: `Container ${name}`, text, status }),
    images: () => run.snapshot().images,
    containers: () => run.snapshot().containers.map(({ name, state }) => `${name} ${state}`),
  };
}

describe('the download of an image', () => {
  test('goes from waiting to downloaded', () => {
    const { image, layer, images } = start();
    const state = () => images()[0].state;
    image('big:1', 'Pulling');
    expect(state()).toBe('hidden');
    layer('big:1', 'a', 'Pulling fs layer');
    expect(state()).toBe('waiting');
    layer('big:1', 'a', 'Downloading', 1 * MB, 4 * MB);
    expect(images()).toEqual([{ name: 'big:1', state: 'downloading', bytes: 1 * MB, totalBytes: 4 * MB, fraction: 0.25, stillMs: 0 }]);
    layer('big:1', 'a', 'Download complete');
    expect(state()).toBe('unpacking');
    // Docker counts seconds here and not bytes.
    layer('big:1', 'a', 'Extracting', 1);
    expect(images()[0]).toMatchObject({ state: 'unpacking', bytes: 4 * MB, totalBytes: 4 * MB });
    image('big:1', 'Pulled', 'Done');
    expect(images()[0]).toMatchObject({ state: 'downloaded', fraction: 1 });
  });

  test('has no total until the size of every layer is known, and its bar does not start almost full', () => {
    const { layer, images } = start();
    for (const id of ['a', 'b', 'c', 'd']) layer('big:1', id, 'Pulling fs layer');
    layer('big:1', 'a', 'Downloading', 9 * MB, 10 * MB);
    expect(images()[0]).toMatchObject({ bytes: 9 * MB, totalBytes: null, fraction: 0.225 });
    layer('big:1', 'b', 'Downloading', 1 * MB, 30 * MB);
    layer('big:1', 'c', 'Download complete');
    layer('big:1', 'd', 'Already exists');
    expect(images()[0]).toMatchObject({ bytes: 10 * MB, totalBytes: 40 * MB, fraction: 0.25 });
  });

  test('leaves out an image that was there already, but keeps one that an earlier try got', () => {
    const { image, newTry, images } = start();
    image('there:1', 'Skipped', 'Done');
    image('got:1', 'Pulling');
    image('got:1', 'Pulled', 'Done');
    newTry();
    image('got:1', 'Skipped', 'Done');
    expect(images().map(({ name, state }) => `${name} ${state}`)).toEqual(['got:1 downloaded']);
  });

  test('says that it failed', () => {
    const { image, images } = start();
    image('gone:1', 'not found', 'Error');
    expect(images()[0]).toMatchObject({ state: 'failed', stillMs: 0 });
  });
});

describe('how long a download stands still', () => {
  const stillOf = (images: { name: string; stillMs: number }[]) => Object.fromEntries(images.map(({ name, stillMs }) => [name, stillMs]));

  test('goes on over a restart that gets the same data again, and ends with new data', () => {
    const { layer, image, wait, newTry, images } = start();
    image('big:1', 'Pulling');
    layer('big:1', 'base', 'Already exists');
    layer('big:1', 'a', 'Downloading', 5 * MB, 9 * MB);
    layer('big:1', 'a', 'Downloading', 6 * MB, 9 * MB);
    wait(120_000);
    layer('big:1', 'a', 'Downloading', 6 * MB, 9 * MB);
    newTry();
    image('big:1', 'Pulling');
    layer('big:1', 'base', 'Pulling fs layer');
    layer('big:1', 'a', 'Pulling fs layer');
    layer('big:1', 'base', 'Already exists');
    expect(images()[0]).toMatchObject({ bytes: 6 * MB, totalBytes: 9 * MB });
    layer('big:1', 'a', 'Downloading', 6 * MB, 9 * MB);
    wait(60_000);
    expect(stillOf(images())).toEqual({ 'big:1': 180_000 });
    layer('big:1', 'a', 'Downloading', 7 * MB, 9 * MB);
    expect(stillOf(images())).toEqual({ 'big:1': 0 });
  });

  test('sees data again when Docker starts the image from the beginning', () => {
    const { layer, wait, newTry, images } = start();
    layer('big:1', 'a', 'Downloading', 6 * MB, 9 * MB);
    wait(120_000);
    newTry();
    layer('big:1', 'a', 'Downloading', 0, 9 * MB);
    layer('big:1', 'a', 'Downloading', 1 * MB, 9 * MB);
    expect(images()[0]).toMatchObject({ bytes: 1 * MB, stillMs: 0 });
  });

  test('does not count for an image that waits while another one gets data, or for its turn on the host', () => {
    const { run, layer, wait, images } = start();
    layer('first:1', 'a', 'Downloading', 1 * MB, 9 * MB);
    layer('second:1', 'b', 'Pulling fs layer');
    wait(90_000);
    layer('first:1', 'a', 'Downloading', 2 * MB, 9 * MB);
    wait(1_000);
    expect(stillOf(images())).toEqual({ 'first:1': 1_000, 'second:1': 1_000 });
    wait(90_000);
    run.waitsForTurn();
    expect(stillOf(images())).toEqual({ 'first:1': 0, 'second:1': 0 });
  });
});

describe('an image with a layer that is on the host already', () => {
  test('waits for its turn while another one gets data, and moves with its first own data', () => {
    const { layer, wait, images } = start();
    layer('first:1', 'a', 'Downloading', 1 * MB, 9 * MB);
    layer('second:1', 'base', 'Pulling fs layer');
    layer('second:1', 'b', 'Pulling fs layer');
    layer('second:1', 'base', 'Already exists');
    wait(90_000);
    layer('first:1', 'a', 'Downloading', 2 * MB, 9 * MB);
    wait(1_000);
    expect(images()[1]).toMatchObject({ state: 'waiting', stillMs: 1_000 });
    wait(90_000);
    layer('second:1', 'b', 'Downloading', 1 * MB, 9 * MB);
    expect(images()[1]).toMatchObject({ state: 'downloading', stillMs: 0 });
  });
});

describe('the containers of a stack', () => {
  const CONFIG = {
    name: 'shop',
    services: {
      db: {},
      migrate: {},
      web: { container_name: 'my-web', depends_on: { db: { condition: 'service_healthy' }, migrate: { condition: 'service_completed_successfully' } } },
      worker: { scale: 2 },
      off: { deploy: { replicas: 0 } },
    },
  };

  test('have the names of their services, and a service with several has a row for each', () => {
    const { run, container, containers } = start();
    run.expect(CONFIG);
    expect(containers()).toEqual(['db not_started', 'migrate not_started', 'web not_started', 'worker not_started']);
    container('shop-worker-2', 'Created', 'Done');
    container('shop-worker-1', 'Starting');
    container('my-web', 'Recreate');
    container('shop-old-1', 'Removed', 'Done');
    expect(containers()).toEqual(['db not_started', 'migrate not_started', 'web replacing', 'shop-worker-1 starting', 'shop-worker-2 not_started', 'shop-old-1 removed']);
  });

  test('wait for a health check, or for the end of one that runs once, with the time they wait', () => {
    const { run, container, wait, containers } = start();
    run.expect(CONFIG);
    container('shop-db-1', 'Waiting');
    container('shop-migrate-1', 'Waiting');
    wait(80_000);
    container('shop-db-1', 'Waiting');
    expect(run.snapshot().containers[0]).toEqual({ name: 'db', state: 'waiting_healthy', sinceMs: 80_000 });
    expect(containers()).toContain('migrate waiting_finished');
    container('shop-db-1', 'Healthy', 'Done');
    container('shop-migrate-1', 'Exited', 'Done');
    container('my-web', 'port is already allocated', 'Error');
    expect(containers().slice(0, 3)).toEqual(['db healthy', 'migrate finished', 'web failed']);
  });

  test('are shown by their own names when the config could not be read', () => {
    const { run, container, containers } = start();
    run.expect('not a config');
    container('shop-db-1', 'Started', 'Done');
    expect(containers()).toEqual(['shop-db-1 started']);
  });
});
