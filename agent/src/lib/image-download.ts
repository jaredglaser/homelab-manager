import { ComposeProgress } from './compose-progress';
import type { ComposeFlowIO, ProcessOutcome, ProcessSpec } from './compose-run';

/** Docker counts in steps of 1 MB, so this ends only a download that is slower than about 9 kB/s. */
export const STANDSTILL_MS = 120_000;
const CHECK_EVERY_MS = 5_000;

/** How long a download may take while Docker hides its progress, over all tries. Nobody can tell then whether it still moves. */
export const MAX_HIDDEN_MS = 60 * 60_000;

/** Broken connections in a row that did not get the download any further. */
const MAX_BROKEN_IN_VAIN = 10;

const NO_CONNECTION = /dial tcp/i;
const BROKEN_CONNECTION = /blobs\/.*timeout awaiting response headers|unexpected EOF|short read|connection reset|broken pipe|i\/o timeout|TLS handshake timeout|Client\.Timeout|http2:/i;

/** Every download that runs on this host for the app. */
const running = new Set<Download>();

/** One try at `docker compose pull`. */
class Download {
  readonly progress = new ComposeProgress();
  /** What made the app end this try, null while it may go on. */
  ended: { image: string; hidden: boolean } | null = null;
  /**
   * Docker downloads three layers at a time, so while another download gets data, this one may only be waiting for its
   * turn. A download whose layers Docker hides may be getting data too, but two such downloads must not wait for each other.
   */
  waitsForTurn = false;
  private excusedAt = 0;

  constructor(private readonly hiddenSince: number) {}

  /** Returns true once the download has stood still, or Docker has shown nothing of it, for too long. */
  check(now: number): boolean {
    const unfinished = this.progress.unfinished();
    this.waitsForTurn = false;
    if (!unfinished) return false;
    const { image, state } = unfinished;
    this.waitsForTurn = (state === 'hidden' || state === 'queued') && [...running].some((other) => other !== this && this.mayBlockThis(other, now));
    if (this.waitsForTurn) {
      this.excusedAt = now;
      this.progress.watcher?.waitsForTurn();
    }
    const movedAt = state === 'hidden' ? Math.max(this.hiddenSince, this.progress.gotDataAt) : this.progress.movedAt;
    // Docker says nothing more when another download unpacks the same layer at that moment, so a silent unpacking can hide a frozen download.
    const hidden = state === 'hidden' || state === 'unpacking';
    if (now - Math.max(movedAt, this.excusedAt) >= (hidden ? MAX_HIDDEN_MS : STANDSTILL_MS)) this.ended ??= { image, hidden };
    return this.ended !== null;
  }

  private mayBlockThis(other: Download, now: number): boolean {
    return now - other.progress.gotDataAt < STANDSTILL_MS || (other.progress.hidesLayers() && !this.progress.hidesLayers());
  }
}

function endedMessage({ image, hidden }: { image: string; hidden: boolean }): string {
  const reason = hidden ? 'took over an hour and showed no progress' : 'stopped moving and a restart did not help';
  return `The download of ${image} ${reason}, so the deploy was ended. Your containers were not changed. Deploy again to try again.`;
}

/**
 * Runs `docker compose pull`. A download that Docker shows has no limit on how long it takes. It is ended when it stands
 * still for two minutes, and started again once, or each time it got further.
 *
 * Docker can hide the progress of a repeated download. Nobody can tell then whether it moves, and a restart could throw
 * away what it got, because some registries cannot continue a layer in the middle. Such a download is left alone and
 * ended after an hour.
 *
 * A broken connection is tried again each time the download got further, and up to ten times in a row when it may have
 * got data. A try that was still waiting for its turn is also repeated, because the socket proxy cuts a connection that
 * stays silent for ten minutes.
 */
export async function downloadImages(io: ComposeFlowIO, pull: ProcessSpec): Promise<ProcessOutcome & { stuck?: true }> {
  let restarted = false;
  let brokenInVain = 0;
  let hiddenSince: number | null = null;
  const reached = new Map<string, number>();
  for (;;) {
    const startedAt = Date.now();
    const download: Download = new Download(hiddenSince ?? startedAt);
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

    if (io.cancel.requested) {
      logProgress(io, progress, '');
      return outcome;
    }

    const failed = outcome.exitCode !== 0 && !outcome.readError;
    const ended = failed ? download.ended : null;
    const broken = failed && ended === null && BROKEN_CONNECTION.test(progress.error) && !NO_CONNECTION.test(progress.error);
    const hidden = progress.hidesLayers();
    const gotData = progress.gotFurther(new Map());
    const further = progress.gotFurther(reached);
    // Counted over all tries, because the socket proxy cuts every try after ten minutes of silence.
    hiddenSince = hidden && !further && !download.waitsForTurn ? hiddenSince ?? startedAt : null;
    if (ended !== null && !ended.hidden && (further || !restarted)) {
      restarted = true;
      io.log(`The download of ${ended.image} stopped moving. Starting it again.`);
      continue;
    }
    // A try can get data and still not get further, because Docker sometimes deletes the unfinished layers before the next try and starts them from zero.
    brokenInVain = further ? 0 : brokenInVain + 1;
    if (broken && (further || download.waitsForTurn || ((gotData || hidden) && brokenInVain <= MAX_BROKEN_IN_VAIN))) {
      // No pause, because Docker then deletes them more often.
      io.log(`The connection broke during the download (${progress.error.split('\n')[0]}). Trying again.`);
      continue;
    }

    logProgress(io, progress, ended === null ? progress.error : endedMessage(ended));
    return ended === null ? outcome : { ...outcome, stuck: true };
  }
}

/** The error goes last and to stderr, because the manager shows the last line as the reason of a failed deploy. */
export function logProgress(io: ComposeFlowIO, progress: ComposeProgress, error = progress.error): void {
  for (const line of progress.summary()) io.log(line);
  if (error) io.log(error, 'stderr');
}
