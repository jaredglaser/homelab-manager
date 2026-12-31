import { ComposeProgress } from './compose-progress';
import type { ComposeFlowIO, ProcessOutcome, ProcessSpec } from './compose-run';

/** Docker counts in steps of 1 MB, so this ends only a download that is slower than about 9 kB/s. */
export const STANDSTILL_MS = 120_000;
const CHECK_EVERY_MS = 5_000;

/** Tries in a row that get no new data, or that Docker shows nothing about. With two minutes for each, a download goes on for ten minutes while Docker hides it. */
const MAX_TRIES_IN_VAIN = 5;
/** Docker deletes the unfinished layers and the attestation of a download a few seconds after it ended. */
const FORGET_DOWNLOAD_MS = 10_000;

const NO_CONNECTION = /dial tcp/i;
const BROKEN_CONNECTION = /blobs\/.*timeout awaiting response headers|unexpected EOF|short read|connection reset|broken pipe|i\/o timeout|TLS handshake timeout|Client\.Timeout|http2:/i;

/** Every download that runs on this host for the app. */
const running = new Set<Download>();

/** One try at `docker compose pull`. */
class Download {
  readonly progress = new ComposeProgress();
  /** The image whose download stood still for too long. */
  stuckImage: string | null = null;
  /**
   * Docker downloads three layers at a time, so while another download gets data, this one may only be waiting for its
   * turn. A download whose layers Docker hides may be getting data too, but two such downloads must not wait for each other.
   */
  waitsForTurn = false;
  private excusedAt = 0;

  /** Returns true once the download has stood still for too long. */
  check(now: number): boolean {
    const waiting = this.progress.waitingForData();
    this.waitsForTurn = waiting?.started === false && [...running].some((other) => other !== this && this.mayBlockThis(other, now));
    if (!waiting || this.waitsForTurn) this.excusedAt = now;
    else if (now - Math.max(this.progress.movedAt, this.excusedAt) >= STANDSTILL_MS) this.stuckImage ??= waiting.image;
    return this.stuckImage !== null;
  }

  private mayBlockThis(other: Download, now: number): boolean {
    return now - other.progress.gotDataAt < STANDSTILL_MS || (other.progress.hidesLayers() && !this.progress.hidesLayers());
  }
}

function stuckMessage(image: string): string {
  return `The download of ${image} stopped moving and a restart did not help, so the deploy was ended. Your containers were not changed. Deploy again to try again.`;
}

/**
 * Runs `docker compose pull` with no limit on how long it takes. A try that stands still for two minutes is ended.
 * Another try follows the first standstill, every standstill or broken connection of a try that got further than the
 * ones before it, and up to five broken connections in a row that got any data. A try that was still waiting for its turn is also repeated, because the socket proxy cuts a connection
 * that stays silent for ten minutes.
 *
 * While Docker hides the layers, nobody can tell a frozen download from one that moves. Starting it again fixes a frozen
 * one and costs nothing otherwise, because Docker goes on where it was. After five such tries the download starts from
 * zero, once, where Docker shows the layers again and the rules above hold.
 */
export async function downloadImages(
  io: ComposeFlowIO,
  pull: ProcessSpec,
  pause: (ms: number) => Promise<unknown> = Bun.sleep,
): Promise<ProcessOutcome> {
  let triesInVain = 0;
  let startedFromZero = false;
  const reached = new Map<string, number>();
  for (let attempt = 1; ; attempt++) {
    const download = new Download();
    const { progress } = download;
    const stop = new AbortController();
    const watch = setInterval(() => {
      if (download.check(Date.now())) stop.abort();
    }, CHECK_EVERY_MS);
    running.add(download);
    let outcome: ProcessOutcome;
    try {
      outcome = await io.run({ ...pull, signal: stop.signal }, undefined, progress);
    } finally {
      clearInterval(watch);
      running.delete(download);
    }

    const failed = outcome.exitCode !== 0 && !outcome.readError;
    const stuck = failed ? download.stuckImage : null;
    const broken = failed && stuck === null && BROKEN_CONNECTION.test(progress.error) && !NO_CONNECTION.test(progress.error);
    const gotData = progress.gotFurther(new Map());
    const further = progress.gotFurther(reached);
    if (further) {
      triesInVain = 0;
      startedFromZero = false;
    } else {
      triesInVain++;
    }

    if ((stuck !== null || broken) && !further && progress.hidesLayers() && !(startedFromZero && triesInVain > MAX_TRIES_IN_VAIN)) {
      if (triesInVain <= MAX_TRIES_IN_VAIN) {
        io.log('Docker shows no progress for this download. Starting it again where it stopped.');
        continue;
      }
      io.log('Docker still shows no progress. Starting the download from zero.');
      startedFromZero = true;
      triesInVain = 0;
      await pause(FORGET_DOWNLOAD_MS);
      continue;
    }
    if (stuck !== null && (further || attempt === 1)) {
      io.log(`The download of ${stuck} stopped moving. Starting it again.`);
      continue;
    }
    // A try can get data and still not get further, because Docker sometimes deletes the unfinished layers before the next try and starts them from zero.
    if (broken && (further || download.waitsForTurn || (gotData && triesInVain <= MAX_TRIES_IN_VAIN))) {
      // No pause, because a pause makes sure that Docker deletes them.
      io.log(`The connection broke during the download (${progress.error.split('\n')[0]}). Trying again.`);
      continue;
    }

    logProgress(io, progress, stuck === null ? progress.error : stuckMessage(stuck));
    return outcome;
  }
}

/** The error goes last and to stderr, because the manager shows the last line as the reason of a failed deploy. */
export function logProgress(io: ComposeFlowIO, progress: ComposeProgress, error = progress.error): void {
  for (const line of progress.summary()) io.log(line);
  if (error) io.log(error, 'stderr');
}
