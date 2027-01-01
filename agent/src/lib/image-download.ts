import { ComposeProgress } from './compose-progress';
import type { ComposeFlowIO, ProcessOutcome, ProcessSpec } from './compose-run';

/** Docker counts in steps of 1 MB, so this ends only a download that is slower than about 9 kB/s. */
export const STANDSTILL_MS = 120_000;
const CHECK_EVERY_MS = 5_000;

/** How long a download may take while Docker hides its progress: tries of 2, 4, 8, 16 and 32 minutes, about an hour in all. */
const MAX_HIDDEN_MS = 31 * STANDSTILL_MS;

/** Broken connections in a row that did not get the download any further. */
const MAX_BROKEN_IN_VAIN = 10;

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

  constructor(private readonly hiddenLimitMs: number) {}

  /** Returns true once the download has stood still for too long. */
  check(now: number): boolean {
    const waiting = this.progress.waitingForData();
    this.waitsForTurn = waiting?.started === false && [...running].some((other) => other !== this && this.mayBlockThis(other, now));
    if (this.waitsForTurn) this.progress.watcher?.waitsForTurn();
    if (!waiting || this.waitsForTurn) this.excusedAt = now;
    else if (now - Math.max(this.progress.movedAt, this.excusedAt) >= this.limitMs()) this.stuckImage ??= waiting.image;
    return this.stuckImage !== null;
  }

  private limitMs(): number {
    return this.progress.hidesLayers() ? this.hiddenLimitMs : STANDSTILL_MS;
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
 * ones before it, and up to ten broken connections in a row that may have got data. A try that was still waiting for its
 * turn is also repeated, because the socket proxy cuts a connection that stays silent for ten minutes.
 *
 * While Docker hides the layers, nobody can tell a frozen download from one that moves. Starting it again fixes a frozen
 * one. Some registries cannot continue a layer in the middle, so a try that is ended loses what it got. Each try therefore
 * gets twice the time of the one before, and the download is given up after about an hour.
 */
export async function downloadImages(io: ComposeFlowIO, pull: ProcessSpec): Promise<ProcessOutcome & { stuck?: true }> {
  let brokenInVain = 0;
  let hiddenLimitMs = STANDSTILL_MS;
  let hiddenSince: number | null = null;
  const reached = new Map<string, number>();
  for (let attempt = 1; ; attempt++) {
    const download = new Download(hiddenLimitMs);
    const { progress } = download;
    const startedAt = Date.now();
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

    if (io.cancel.requested) {
      logProgress(io, progress, '');
      return outcome;
    }

    const failed = outcome.exitCode !== 0 && !outcome.readError;
    const stuck = failed ? download.stuckImage : null;
    const broken = failed && stuck === null && BROKEN_CONNECTION.test(progress.error) && !NO_CONNECTION.test(progress.error);
    const hidden = progress.hidesLayers();
    const gotData = progress.gotFurther(new Map());
    const further = progress.gotFurther(reached);
    hiddenSince = hidden && !further ? hiddenSince ?? startedAt : null;
    // Counted over all tries, because the socket proxy cuts every try after ten minutes of silence.
    const hiddenTooLong = hiddenSince !== null && Date.now() - hiddenSince >= MAX_HIDDEN_MS;
    if (stuck !== null && hiddenSince !== null && !hiddenTooLong) {
      if (hiddenLimitMs === STANDSTILL_MS) io.log('Docker shows no progress for this download. In case it is stuck, it is started again after 2, 4, 8 and 16 minutes, and ended 32 minutes after that.');
      hiddenLimitMs *= 2;
      brokenInVain = 0;
      continue;
    }
    if (stuck !== null && (further || attempt === 1)) {
      io.log(`The download of ${stuck} stopped moving. Starting it again.`);
      continue;
    }
    // A try can get data and still not get further, because Docker sometimes deletes the unfinished layers before the next try and starts them from zero.
    brokenInVain = further ? 0 : brokenInVain + 1;
    if (broken && !hiddenTooLong && (further || download.waitsForTurn || ((gotData || hidden) && brokenInVain <= MAX_BROKEN_IN_VAIN))) {
      // No pause, because Docker then deletes them more often.
      io.log(`The connection broke during the download (${progress.error.split('\n')[0]}). Trying again.`);
      continue;
    }

    const stuckImage = stuck ?? (broken && hiddenTooLong ? progress.waitingForData()?.image : undefined);
    logProgress(io, progress, stuckImage === undefined ? progress.error : stuckMessage(stuckImage));
    return stuckImage === undefined ? outcome : { ...outcome, stuck: true };
  }
}

/** The error goes last and to stderr, because the manager shows the last line as the reason of a failed deploy. */
export function logProgress(io: ComposeFlowIO, progress: ComposeProgress, error = progress.error): void {
  for (const line of progress.summary()) io.log(line);
  if (error) io.log(error, 'stderr');
}
