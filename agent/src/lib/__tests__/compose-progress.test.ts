import { describe, expect, test } from 'bun:test';
import { ComposeProgress, ProgressSink } from '../compose-progress';
import { BufferedSink } from '../compose-run';

const IMAGE = 'Image nginx:1';
const encoder = new TextEncoder();

function layer(text: string, current = 0, total = 0, { id = 'l1', image = IMAGE, status = 'Working' } = {}): string {
  return JSON.stringify({ id, parent_id: image, status, text, current, total });
}

function item(id: string, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ id, status: 'Working', text, ...extra });
}

/** Gives every line its own second, so `movedAt` tells which line last counted as progress. */
function readAll(...lines: string[]) {
  let now = 0;
  const progress = new ComposeProgress(() => now);
  const logged = lines.map((line) => {
    now += 1000;
    return progress.read(line);
  });
  return { progress, logged };
}

describe('what counts as progress', () => {
  test('more bytes do, the same number does not', () => {
    expect(readAll(layer('Downloading', 1, 9), layer('Downloading', 2, 9)).progress.movedAt).toBe(2000);
    expect(readAll(layer('Downloading', 2, 9), layer('Downloading', 2, 9), layer('Downloading', 2, 9)).progress.movedAt).toBe(1000);
  });

  test('another state does, and so does every report while Docker unpacks a layer', () => {
    expect(readAll(layer('Pulling fs layer'), layer('Downloading', 0, 9)).progress.movedAt).toBe(2000);
    expect(readAll(layer('Extracting', 1), layer('Extracting', 1)).progress.movedAt).toBe(2000);
  });

  test('an image that repeats its state does not', () => {
    expect(readAll(item(IMAGE, 'Pulling'), item(IMAGE, 'Pulling')).progress.movedAt).toBe(1000);
  });
});

describe('unfinished', () => {
  const unfinished = (...lines: string[]) => readAll(...lines).progress.unfinished();

  test('names the image of an unfinished download', () => {
    expect(unfinished(layer('Downloading', 3, 9))).toEqual({ image: 'nginx:1', state: 'downloading' });
  });

  test('tells a layer that waits for its turn from an image whose layers Docker hides', () => {
    expect(unfinished(layer('Pulling fs layer'))).toEqual({ image: 'nginx:1', state: 'queued' });
    expect(unfinished(item(IMAGE, 'Pulling'))).toEqual({ image: 'nginx:1', state: 'hidden' });
  });

  test('says that Docker unpacks only when nothing downloads, because Docker may never report the end of it', () => {
    expect(unfinished(layer('Extracting', 1, 0, { id: 'l2' }))).toEqual({ image: 'nginx:1', state: 'unpacking' });
    expect(unfinished(layer('Downloading', 3, 9), layer('Extracting', 1, 0, { id: 'l2' }))).toEqual({ image: 'nginx:1', state: 'downloading' });
  });

  test('leaves out an image that is there, also when Docker still reports that it unpacks', () => {
    const other = 'Image redis:7';
    const there = [item(IMAGE, 'Pulling'), layer('Extracting'), item(IMAGE, 'Pulled')];
    expect(unfinished(...there)).toBeNull();
    expect(unfinished(...there, item(other, 'Pulling'))).toEqual({ image: 'redis:7', state: 'hidden' });
  });

  test('is null when everything is there, and before anything is known', () => {
    expect(unfinished(layer('Downloading', 9, 9))).toBeNull();
    expect(unfinished(item(IMAGE, 'Pulled'), layer('Pull complete', 0, 0, { status: 'Done' }))).toBeNull();
    expect(unfinished()).toBeNull();
  });
});

describe('gotFurther', () => {
  test('is true only for data that no earlier try had', () => {
    const reached = new Map<string, number>();
    expect(readAll(layer('Downloading', 1, 9), layer('Downloading', 5, 9)).progress.gotFurther(reached)).toBe(true);
    expect(readAll(layer('Downloading', 0, 9), layer('Downloading', 5, 9)).progress.gotFurther(reached)).toBe(false);
    expect(readAll(layer('Downloading', 0, 9), layer('Downloading', 6, 9)).progress.gotFurther(reached)).toBe(true);
  });

  test('does not count what was on the host before the first try', () => {
    expect(readAll(layer('Downloading', 5, 9), layer('Downloading', 5, 9)).progress.gotFurther(new Map())).toBe(false);
    expect(readAll(layer('Already exists', 0, 0, { status: 'Done' })).progress.gotFurther(new Map())).toBe(false);
  });
});

describe('what ends up in the log', () => {
  test('is one line for each image and container, without the images that were there already', () => {
    const { progress } = readAll(
      item(IMAGE, 'Pulling'), layer('Downloading', 1, 9), item(IMAGE, 'Pulled'),
      item('Image redis:7', 'Skipped', { details: 'Image is already present locally' }),
      item('Container web-1', 'Creating'), item('Container web-1', 'Started'),
    );
    expect(progress.summary()).toEqual(['Image nginx:1 Pulled', 'Container web-1 Started']);
  });

  test('an error has each line once, and a reason that is not part of it stays with its image', () => {
    const { progress } = readAll(
      item('Image gone:1', 'Error', { status: 'Error', details: 'not found' }),
      item('Image locked:1', 'Error', { status: 'Error', details: 'access denied' }),
      JSON.stringify({ error: true, message: 'gone:1: not found\ngone:1: not found\n' }),
    );
    expect(progress.error).toBe('gone:1: not found');
    expect(progress.summary()).toEqual(['Image gone:1 Error', 'Image locked:1 Error: access denied']);
  });

  test('warnings and lines that are no progress go to the log at once, build steps do not', () => {
    const { logged } = readAll('{"level":"warning","msg":"The \\"A\\" variable is not set."}', 'plain text', '{"other":1}', '{broken', '{"vertexes":[]}');
    expect(logged).toEqual(['warning: The "A" variable is not set.', 'plain text', '{"other":1}', '{broken', null]);
  });

  test('the sink keeps progress out of the output and passes the rest on', () => {
    const output = new BufferedSink();
    const progress = new ComposeProgress();
    const sink = new ProgressSink(output, progress);
    const progressLine = `${item(IMAGE, 'Pulling')}\n`;
    sink.write('stderr', encoder.encode(progressLine.slice(0, 10)));
    sink.write('stderr', encoder.encode(`${progressLine.slice(10)}a hint\n`));
    sink.end('stderr');
    expect(output.text('stderr')).toBe('a hint\n');
    expect(progress.summary()).toEqual(['Image nginx:1 Pulling']);
  });
});
