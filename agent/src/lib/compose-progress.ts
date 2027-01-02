import { z } from 'zod';
import type { OutputSink, OutputStreamName } from './compose-run';
import { LineSplitter } from './line-splitter';

const zStatusEvent = z.object({
  id: z.string(),
  parent_id: z.string().optional(),
  status: z.string(),
  text: z.string().default(''),
  details: z.string().default(''),
  current: z.number().default(0),
  total: z.number().default(0),
});
export type StatusEvent = z.infer<typeof zStatusEvent>;

/** One line of `docker compose --progress json`: a warning, the final error, a build step, or the state of an image, a layer of an image, a container or a network. */
const zProgressLine = z.union([
  z.object({ level: z.string(), msg: z.string() }),
  z.object({ error: z.literal(true), message: z.string().optional() }),
  // The steps of an image build. Compose reports the build itself as an image.
  z.object({ vertexes: z.array(z.unknown()) }),
  z.object({ statuses: z.array(z.unknown()) }),
  z.object({ logs: z.array(z.unknown()) }),
  z.object({ warnings: z.array(z.unknown()) }),
  zStatusEvent,
]);

interface Item {
  text: string;
  busy: boolean;
  /** Why it failed, empty for anything else. */
  reason: string;
}

interface Layer {
  image: string;
  text: string;
  bytes: number;
  total: number;
  /** Bytes at the first download report. Docker keeps what an earlier try got, so a layer can start in the middle. */
  startedAt: number | undefined;
}

export const IMAGE_PREFIX = 'Image ';
export const CONTAINER_PREFIX = 'Container ';
/** What Compose reports for a container without stopping or removing one that was there before. */
const LEAVES_OTHERS_ALONE = new Set(['Creating', 'Created', 'Starting', 'Started', 'Running', 'Waiting', 'Healthy', 'Exited']);
const DOWNLOADED = Number.POSITIVE_INFINITY;
const LAYER_WAITS = new Set(['Pulling fs layer', 'Waiting']);
export const UNPACKING = new Set(['Verifying Checksum', 'Extracting']);

/** Sees every state that Compose reports, for the page. */
export interface ProgressWatcher {
  /** A command starts, which reports everything from the beginning. */
  newTry(): void;
  status(event: StatusEvent): void;
  /** A download gets no data because another one on this host has its turn. */
  waitsForTurn(): void;
}

export function isDownloadDone({ status, text }: StatusEvent): boolean {
  return status === 'Done' || UNPACKING.has(text);
}

/** What one `docker compose` command has reported so far. */
export class ComposeProgress {
  /** Last time Docker reported something new. A frozen download repeats the same numbers, which does not count. */
  movedAt: number;
  /** Last time a layer of this command got data, 0 before the first. */
  gotDataAt = 0;
  error = '';
  /** True once this command has stopped or removed a container. */
  replacesContainers = false;
  watcher: ProgressWatcher | undefined;
  private readonly items = new Map<string, Item>();
  private readonly layers = new Map<string, Layer>();

  constructor(private readonly now: () => number = Date.now, private readonly onItem: () => void = () => undefined) {
    this.movedAt = now();
  }

  /** Takes in one line of output. Returns what belongs in the log right away, or null for progress. */
  read(line: string): string | null {
    const parsed = zProgressLine.safeParse(parseJson(line));
    if (!parsed.success) return line;
    const event = parsed.data;
    if ('msg' in event) return `${event.level}: ${event.msg}`;
    if ('error' in event) {
      // Compose can repeat the same line for each layer.
      this.error = [...new Set((event.message ?? '').split('\n').map((text) => text.trim()).filter(Boolean))].join('\n');
    } else if (!('id' in event)) {
      return null;
    } else if (event.parent_id === undefined) {
      this.watcher?.status(event);
      const before = this.items.get(event.id);
      if (before?.text !== event.text) this.movedAt = this.now();
      this.items.set(event.id, event.status === 'Error' ? { text: 'Error', busy: false, reason: event.details || event.text } : { text: event.text, busy: event.status === 'Working', reason: '' });
      if (event.id.startsWith(CONTAINER_PREFIX) && !LEAVES_OTHERS_ALONE.has(event.text)) this.replacesContainers = true;
      this.onItem();
    } else {
      this.watcher?.status(event);
      this.readLayer(`${event.parent_id} ${event.id}`, event.parent_id, event);
    }
    return null;
  }

  private readLayer(key: string, image: string, event: StatusEvent): void {
    const before = this.layers.get(key);
    const done = isDownloadDone(event);
    const bytes = done ? DOWNLOADED : event.current;
    if (before?.text !== event.text || bytes > before.bytes || UNPACKING.has(event.text)) this.movedAt = this.now();
    // The first download report does not count, because it also contains what an earlier try got.
    if (before?.startedAt !== undefined && bytes > before.bytes) this.gotDataAt = this.now();
    const firstReport = before === undefined && done ? DOWNLOADED : undefined;
    this.layers.set(key, {
      image,
      text: event.text,
      bytes,
      total: event.total,
      startedAt: before?.startedAt ?? firstReport ?? (event.text === 'Downloading' ? bytes : undefined),
    });
  }

  /** An image that is not done, with what Docker does for it, null when nothing is left to do. */
  unfinished(): { image: string; state: 'unpacking' | 'downloading' | 'hidden' | 'queued' } | null {
    // Docker may never report the end of an unpacking that another download did for this one, not even once the image is there.
    const layers = [...this.layers.values()].filter((layer) => this.items.get(layer.image)?.text !== 'Pulled');
    const downloading = layers.find((layer) => layer.text === 'Downloading' && (layer.total === 0 || layer.bytes < layer.total));
    // Before the unpacking, which may have ended long ago.
    if (downloading) return { image: imageName(downloading.image), state: 'downloading' };
    const unpacking = layers.find((layer) => UNPACKING.has(layer.text));
    if (unpacking) return { image: imageName(unpacking.image), state: 'unpacking' };
    const hidden = this.imageWithoutLayers();
    if (hidden !== undefined) return { image: imageName(hidden), state: 'hidden' };
    const queued = layers.find((layer) => LAYER_WAITS.has(layer.text));
    return queued ? { image: imageName(queued.image), state: 'queued' } : null;
  }

  /**
   * True while Docker works on an image without naming any layer. A repeated download of an image that has build
   * attestations can stay like this to the end, because Docker sees that the attestation is there and hides every layer.
   */
  hidesLayers(): boolean {
    return this.imageWithoutLayers() !== undefined;
  }

  private imageWithoutLayers(): string | undefined {
    const known = new Set([...this.layers.values()].map((layer) => layer.image));
    return [...this.items].find(([id, item]) => id.startsWith(IMAGE_PREFIX) && item.text === 'Pulling' && !known.has(id))?.[0];
  }

  /** The containers that have to become healthy or finish before Compose goes on. Empty while Compose still changes anything else. */
  awaitedContainers(): string[] {
    const busy = [...this.items].filter(([, item]) => item.busy);
    if (busy.some(([id, item]) => item.text !== 'Waiting' || !id.startsWith(CONTAINER_PREFIX))) return [];
    return busy.map(([id]) => id.slice(CONTAINER_PREFIX.length));
  }

  /**
   * True when this command downloaded data that no earlier one had. `reached` holds the most bytes of each layer over
   * all of them and is updated here.
   */
  gotFurther(reached: Map<string, number>): boolean {
    let further = false;
    for (const [key, layer] of this.layers) {
      const before = Math.max(reached.get(key) ?? 0, layer.startedAt ?? 0);
      if (layer.bytes > before) further = true;
      reached.set(key, Math.max(before, layer.bytes));
    }
    return further;
  }

  /** One line for each image, container and network with its last state. Images that were there already are left out. */
  summary(): string[] {
    return [...this.items].flatMap(([id, { text, reason }]) => {
      if (text === 'Skipped') return [];
      return [`${id} ${text}${reason && !this.error.includes(reason) ? `: ${reason}` : ''}`];
    });
  }
}

export function imageName(id: string): string {
  return id.startsWith(IMAGE_PREFIX) ? id.slice(IMAGE_PREFIX.length) : id;
}

function parseJson(line: string): unknown {
  if (!line.startsWith('{')) return undefined;
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

const MAX_PROGRESS_LINE_CHARS = 64 * 1024;
const encoder = new TextEncoder();

/** Hands Compose's JSON progress to `progress` and passes every other line on. */
export class ProgressSink implements OutputSink {
  private readonly splitters: Record<OutputStreamName, LineSplitter>;

  constructor(private readonly output: OutputSink, progress: ComposeProgress) {
    const splitterFor = (stream: OutputStreamName) => new LineSplitter((line) => {
      const text = progress.read(line);
      if (text !== null) output.write(stream, encoder.encode(`${text}\n`));
    }, MAX_PROGRESS_LINE_CHARS);
    this.splitters = { stdout: splitterFor('stdout'), stderr: splitterFor('stderr') };
  }

  write(stream: OutputStreamName, chunk: Uint8Array<ArrayBuffer>): void {
    this.splitters[stream].push(chunk);
  }

  end(stream: OutputStreamName): void {
    this.splitters[stream].end();
    this.output.end(stream);
  }
}
