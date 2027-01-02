import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { ComposeProgress } from '../compose-progress';
import type { ComposeFlowIO, ProcessOutcome, ProcessSpec } from '../compose-run';
import { RunCancel } from '../run-cancel';
import { downloadImages, MAX_HIDDEN_MS, STANDSTILL_MS } from '../image-download';

const PULL: ProcessSpec = { cmd: ['docker', 'compose', 'pull'] };
const EOF = 'failed to copy: unexpected EOF';

interface Try {
  progress: ComposeProgress;
  aborted: () => boolean;
  /** Reports the bytes of one layer. */
  bytes: (current: number, image?: string) => void;
  waiting: (image?: string) => void;
  extracting: () => void;
  /** Reports the image and none of its layers. */
  hidden: () => void;
  end: (exitCode: number, error?: string) => void;
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

async function wait(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 5_000) {
    jest.advanceTimersByTime(5_000);
    await settle();
  }
}

function start() {
  const tries: Try[] = [];
  const log: string[] = [];
  const unused = () => { throw new Error('not used by a download'); };
  const io: ComposeFlowIO = {
    cancel: new RunCancel(),
    phase: unused,
    runQuiet: unused,
    expect: unused,
    serviceOf: unused,
    servicesBehindRunOnce: unused,
    log: (line, stream = 'stdout') => { log.push(`${stream}: ${line}`); },
    run: (spec, timeoutMs, progress) => {
      expect(timeoutMs).toBeUndefined();
      if (!progress || !spec.signal) throw new Error('a download needs its progress and a way to end it');
      const signal = spec.signal;
      const { promise, resolve } = Promise.withResolvers<ProcessOutcome>();
      const layer = (text: string, current: number, image: string) =>
        progress.read(JSON.stringify({ id: 'l1', parent_id: `Image ${image}`, status: 'Working', text, current, total: 1000 }));
      const end: Try['end'] = (exitCode, error) => {
        if (error) progress.read(JSON.stringify({ error: true, message: error }));
        resolve({ exitCode, timedOut: false });
      };
      signal.addEventListener('abort', () => end(130));
      tries.push({
        progress,
        aborted: () => signal.aborted,
        bytes: (current, image = 'big:1') => { layer('Downloading', current, image); },
        waiting: (image = 'big:1') => { layer('Pulling fs layer', 0, image); },
        extracting: () => { layer('Extracting', 1, 'big:1'); },
        hidden: () => { progress.read(JSON.stringify({ id: 'Image big:1', status: 'Working', text: 'Pulling' })); },
        end,
      });
      return promise;
    },
  };
  return { tries, log, done: downloadImages(io, PULL) };
}

const STUCK = 'stderr: The download of big:1 stopped moving and a restart did not help, so the deploy was ended. Your containers were not changed. Deploy again to try again.';
const HIDDEN_TOO_LONG = 'stderr: The download of big:1 took over an hour and showed no progress, so the deploy was ended. Your containers were not changed. Deploy again to try again.';
const AGAIN = 'stdout: The download of big:1 stopped moving. Starting it again.';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

describe('a download that stands still', () => {
  test('is started again once after two minutes and ended after two more, with the reason last', async () => {
    const { tries, log, done } = start();
    tries[0].bytes(0);
    tries[0].bytes(30);
    await wait(STANDSTILL_MS - 10_000);
    expect(tries[0].aborted()).toBe(false);
    await wait(15_000);
    expect(tries[0].aborted()).toBe(true);
    expect(log).toEqual([AGAIN]);

    tries[1].bytes(30);
    await wait(STANDSTILL_MS + 5_000);
    expect(await done).toMatchObject({ exitCode: 130, stuck: true });
    expect(tries).toHaveLength(2);
    expect(log).toEqual([AGAIN, STUCK]);
  });

  test('gets another restart each time it got further', async () => {
    const { tries, log, done } = start();
    for (const reached of [30, 60, 90]) {
      tries.at(-1)?.bytes(0);
      tries.at(-1)?.bytes(reached);
      await wait(STANDSTILL_MS + 5_000);
    }
    expect(log).toEqual([AGAIN, AGAIN, AGAIN]);
    tries[3].end(0);
    expect(await done).toMatchObject({ exitCode: 0 });
  });

  test('counts repeated reports of the same number as standing still', async () => {
    const { tries, log } = start();
    for (let i = 0; i < 26; i++) {
      tries[0].bytes(30);
      await wait(5_000);
    }
    expect(log).toEqual([AGAIN]);
    tries[1].end(0);
  });
});

describe('a download that takes long but works', () => {
  test('goes on for an hour of slow data', async () => {
    const { tries, log, done } = start();
    for (let minute = 1; minute <= 60; minute++) {
      tries[0].bytes(minute);
      await wait(60_000);
    }
    expect(tries[0].aborted()).toBe(false);
    tries[0].end(0);
    expect(await done).toMatchObject({ exitCode: 0 });
    expect(log).toEqual([]);
  });

  test('may unpack for two hours while Docker reports it, and for an hour without a word', async () => {
    const { tries, log, done } = start();
    for (let minute = 0; minute < 120; minute += 10) {
      tries[0].extracting();
      await wait(600_000);
    }
    await wait(MAX_HIDDEN_MS - 610_000);
    expect(tries[0].aborted()).toBe(false);
    await wait(15_000);
    expect(await done).toMatchObject({ stuck: true });
    expect(log.at(-1)).toBe(HIDDEN_TOO_LONG);
  });

  test('may wait for its turn while another download moves, and gets its own two minutes after that', async () => {
    const other = start();
    const mine = start();
    mine.tries[0].waiting('mine:1');
    for (let minute = 1; minute <= 10; minute++) {
      other.tries[0].bytes(minute);
      await wait(60_000);
    }
    expect(mine.tries[0].aborted()).toBe(false);

    other.tries[0].end(0);
    await other.done;
    await wait(STANDSTILL_MS - 15_000);
    expect(mine.tries[0].aborted()).toBe(false);
    await wait(25_000);
    expect(mine.tries[0].aborted()).toBe(true);
    mine.tries[1].end(0);
    await mine.done;
  });
});

describe('a broken connection', () => {
  test('is tried again at once when the download got further', async () => {
    const { tries, log, done } = start();
    tries[0].bytes(0);
    tries[0].bytes(30);
    tries[0].end(1, EOF);
    await settle();
    expect(log).toEqual([`stdout: The connection broke during the download (${EOF}). Trying again.`]);
    tries[1].end(0);
    expect(await done).toMatchObject({ exitCode: 0 });
  });

  test('ends the download when the next try gets no data', async () => {
    const { tries, log, done } = start();
    tries[0].bytes(0);
    tries[0].bytes(30);
    tries[0].end(1, EOF);
    await settle();
    tries[1].bytes(30);
    tries[1].end(1, EOF);
    expect(await done).toMatchObject({ exitCode: 1 });
    expect(log.at(-1)).toBe(`stderr: ${EOF}`);
  });

  test('ends the download after ten more tries that start over and get no further', async () => {
    const { tries, log, done } = start();
    for (let attempt = 0; attempt <= 11; attempt++) {
      tries[attempt].bytes(0);
      tries[attempt].bytes(30);
      tries[attempt].end(1, EOF);
      await settle();
    }
    expect(await done).toMatchObject({ exitCode: 1 });
    expect(tries).toHaveLength(12);
    expect(log.at(-1)).toBe(`stderr: ${EOF}`);
  });

  test('is tried again when the download was only waiting for its turn', async () => {
    const other = start();
    const mine = start();
    mine.tries[0].waiting('mine:1');
    other.tries[0].bytes(1);
    other.tries[0].bytes(2);
    await wait(5_000);
    mine.tries[0].end(1, 'unexpected EOF');
    await settle();
    expect(mine.tries).toHaveLength(2);
    mine.tries[1].end(0);
    other.tries[0].end(0);
    await Promise.all([mine.done, other.done]);
  });

  test('any other error ends the download at once', async () => {
    const { tries, log, done } = start();
    tries[0].bytes(0);
    tries[0].bytes(30);
    tries[0].end(1, 'toomanyrequests: You have reached your pull rate limit');
    expect(await done).toMatchObject({ exitCode: 1 });
    expect(tries).toHaveLength(1);
    expect(log).toEqual(['stderr: toomanyrequests: You have reached your pull rate limit']);
  });
});

describe('a download whose layers Docker hides', () => {
  test('is left alone, and ended after an hour', async () => {
    const { tries, log, done } = start();
    tries[0].hidden();
    await wait(MAX_HIDDEN_MS - 10_000);
    expect(tries[0].aborted()).toBe(false);
    await wait(15_000);
    expect(await done).toMatchObject({ exitCode: 130, stuck: true });
    expect(tries).toHaveLength(1);
    expect(log).toEqual(['stdout: Image big:1 Pulling', HIDDEN_TOO_LONG]);
  });

  test('has an hour over all tries when the socket proxy cuts it every ten minutes', async () => {
    const { tries, log, done } = start();
    for (let cut = 0; cut < 5; cut++) {
      tries[cut].hidden();
      await wait(600_000);
      tries[cut].end(1, EOF);
      await settle();
    }
    tries[5].hidden();
    await wait(595_000);
    expect(tries[5].aborted()).toBe(false);
    await wait(10_000);
    expect(await done).toMatchObject({ stuck: true });
    expect(tries).toHaveLength(6);
    expect(log.at(-1)).toBe(HIDDEN_TOO_LONG);
  });

  test('gets an hour after a restart that hid the progress', async () => {
    const { tries, log, done } = start();
    tries[0].bytes(0);
    tries[0].bytes(30);
    await wait(STANDSTILL_MS + 5_000);
    tries[1].hidden();
    await wait(MAX_HIDDEN_MS - 15_000);
    expect(tries[1].aborted()).toBe(false);
    tries[1].end(0);
    expect(await done).toMatchObject({ exitCode: 0 });
    expect(log).toEqual([AGAIN, 'stdout: Image big:1 Pulling']);
  });

  test('does not save another image of the stack that visibly stands still', async () => {
    const { tries, log, done } = start();
    for (const attempt of [0, 1]) {
      tries[attempt].hidden();
      tries[attempt].bytes(30, 'visible:1');
      await wait(STANDSTILL_MS + 5_000);
    }
    expect(await done).toMatchObject({ stuck: true });
    expect(log.at(-1)).toContain('The download of visible:1 stopped moving and a restart did not help');
  });

  test('gets its hour from the end of a visible download it ran beside', async () => {
    const { tries, done } = start();
    tries[0].hidden();
    for (let minute = 1; minute <= 90; minute++) {
      tries[0].bytes(minute === 90 ? 1000 : minute, 'visible:1');
      await wait(60_000);
    }
    await wait(MAX_HIDDEN_MS - 120_000);
    expect(tries[0].aborted()).toBe(false);
    tries[0].end(0);
    await done;
  });

  test('does not wait for another hidden download', async () => {
    const other = start();
    const mine = start();
    mine.tries[0].hidden();
    other.tries[0].hidden();
    await wait(MAX_HIDDEN_MS + 5_000);
    expect(await mine.done).toMatchObject({ stuck: true });
    expect(await other.done).toMatchObject({ stuck: true });
  });

  test('may be the reason why another download waits for its turn', async () => {
    const hidden = start();
    const mine = start();
    hidden.tries[0].hidden();
    mine.tries[0].waiting('mine:1');
    await wait(MAX_HIDDEN_MS - 10_000);
    expect(mine.tries[0].aborted()).toBe(false);
    hidden.tries[0].end(0);
    mine.tries[0].end(0);
    await Promise.all([hidden.done, mine.done]);
  });

  test('is started again when its connection breaks', async () => {
    const { tries, done } = start();
    for (const error of [EOF, 'Get "https://registry/v2/big/blobs/sha256:1": net/http: timeout awaiting response headers']) {
      tries.at(-1)?.hidden();
      tries.at(-1)?.end(1, error);
      await settle();
    }
    expect(tries).toHaveLength(3);
    tries[2].end(0);
    await done;
  });

  test('ends when its connection breaks more than ten times in a row', async () => {
    const { tries, log, done } = start();
    for (let i = 0; i < 11; i++) {
      tries[i].hidden();
      tries[i].end(1, EOF);
      await settle();
    }
    expect(await done).toMatchObject({ exitCode: 1 });
    expect(log.at(-1)).toBe(`stderr: ${EOF}`);
  });

  test.each([
    'Get "https://registry/v2/": dial tcp 10.0.0.1:443: i/o timeout',
    'Get "https://registry/v2/big/manifests/1": net/http: timeout awaiting response headers',
  ])('ends at once when the registry does not answer: %s', async (error) => {
    const { tries, done } = start();
    tries[0].hidden();
    tries[0].end(1, error);
    expect(await done).toMatchObject({ exitCode: 1 });
    expect(tries).toHaveLength(1);
  });
});
