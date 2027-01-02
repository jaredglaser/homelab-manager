import { z } from 'zod';
import type { ComposeContainerProgress, ComposeImageProgress, ComposeProgressFrame } from '../types/protocol';
import { CONTAINER_PREFIX, imageName, isDownloadDone, IMAGE_PREFIX, UNPACKING, type ProgressWatcher, type StatusEvent } from './compose-progress';

const zService = z.object({
  container_name: z.string().optional(),
  scale: z.number().optional(),
  deploy: z.object({ replicas: z.number().optional() }).nullish(),
  depends_on: z.record(z.string(), z.object({ condition: z.string().optional() })).nullish(),
});
const zProject = z.object({ name: z.string().default(''), services: z.record(z.string(), zService).default({}) });
type Project = z.infer<typeof zProject>;

/** What a `docker compose up` still does with a container, by the word Compose prints. */
const CONTAINER_STATES: Partial<Record<string, ComposeContainerProgress['state']>> = {
  Creating: 'starting',
  Created: 'not_started',
  Recreate: 'replacing',
  Recreated: 'not_started',
  Starting: 'starting',
  Started: 'started',
  Running: 'running',
  Waiting: 'waiting_healthy',
  Healthy: 'healthy',
  Exited: 'finished',
  Stopping: 'removing',
  Stopped: 'removing',
  Removing: 'removing',
  Removed: 'removed',
  Error: 'failed',
};

export interface ComposeService {
  name: string;
  /** True when other services wait for it to end, and not for its health check. */
  runsOnce: boolean;
}

const ON = new Set<ComposeContainerProgress['state']>(['running', 'started', 'healthy', 'waiting_healthy', 'waiting_finished']);

interface Layer {
  /** Bytes, 0 while Docker did not say. Docker never names the size of a small layer. */
  size: number;
  bytes: number;
  /** What this try reported. Null before its first number. */
  reported: number | null;
  done: boolean;
  /** Stays true when another try names the layer as not done for a moment, before it finds the layer on the disk. */
  wasDone: boolean;
  unpacking: boolean;
  downloading: boolean;
}

interface Image {
  text: string;
  movedAt: number;
  layers: Map<string, Layer>;
}

interface Container {
  state: ComposeContainerProgress['state'];
  since: number;
}

/** What the page shows of a whole run. Unlike `ComposeProgress` it goes on over every command, so a download that is started again keeps its numbers. */
export class RunProgress implements ProgressWatcher {
  private readonly images = new Map<string, Image>();
  private readonly containers = new Map<string, Container>();
  private project: Project = { name: '', services: {} };
  private waitedForTurnAt = 0;

  constructor(private readonly onChange: () => void, private readonly now: () => number = Date.now) {}

  /** Takes the output of `docker compose config`, which names the services before Compose gets to them. */
  expect(config: unknown): void {
    const project = zProject.safeParse(config);
    if (!project.success) return;
    this.project = project.data;
    if (Object.keys(project.data.services).length > 0) this.onChange();
  }

  newTry(): void {
    for (const { layers } of this.images.values()) {
      for (const layer of layers.values()) layer.reported = null;
    }
  }

  waitsForTurn(): void {
    this.waitedForTurnAt = this.now();
    this.onChange();
  }

  status(event: StatusEvent): void {
    if (event.parent_id !== undefined) this.readLayer(this.image(event.parent_id), event);
    else if (event.id.startsWith(IMAGE_PREFIX)) this.readImage(event);
    else if (event.id.startsWith(CONTAINER_PREFIX)) this.readContainer(event);
    else return;
    this.onChange();
  }

  private image(id: string): Image {
    const known = this.images.get(id);
    if (known) return known;
    const image = { text: '', movedAt: this.now(), layers: new Map<string, Layer>() };
    this.images.set(id, image);
    return image;
  }

  private readImage(event: StatusEvent): void {
    const image = this.image(event.id);
    // Another try reports an image that is there already as "Pulling" and "Skipped".
    if (image.text === 'Pulled') return;
    const text = event.status === 'Error' ? 'Error' : event.text;
    // A download that is started again says "Pulling" again, which is no progress.
    if (image.text !== text && text !== 'Pulling') image.movedAt = this.now();
    image.text = text;
  }

  private readLayer(image: Image, event: StatusEvent): void {
    const before = image.layers.get(event.id);
    const unpacking = UNPACKING.has(event.text);
    const downloading = event.text === 'Downloading';
    const done = isDownloadDone(event);
    const layer: Layer = {
      size: downloading ? Math.max(event.total, before?.size ?? 0) : before?.size ?? 0,
      bytes: before?.bytes ?? 0,
      reported: before?.reported ?? null,
      done,
      wasDone: done || (before?.wasDone ?? false),
      unpacking,
      downloading,
    };
    if (downloading) {
      // The first number of another try can be what an earlier try got.
      const known = before?.reported ?? (before?.bytes ? Infinity : 0);
      if (event.current > known) image.movedAt = this.now();
      layer.bytes = event.current;
      layer.reported = event.current;
    } else if (done) {
      // The first report of a try can name a layer that an earlier try finished.
      if (unpacking || (before !== undefined && !before.wasDone)) image.movedAt = this.now();
      layer.bytes = layer.size;
    }
    image.layers.set(event.id, layer);
  }

  private readContainer(event: StatusEvent): void {
    const name = event.id.slice(CONTAINER_PREFIX.length);
    let state = event.status === 'Error' ? 'failed' : CONTAINER_STATES[event.text];
    if (state === undefined) return;
    if (state === 'waiting_healthy' && this.serviceOf(name)?.runsOnce) state = 'waiting_finished';
    // Compose reports a container again for each one that waits for it.
    if (this.containers.get(name)?.state === state) return;
    this.containers.set(name, { state, since: this.now() });
  }

  serviceOf(container: string): ComposeService | undefined {
    const { name: project, services } = this.project;
    const name = Object.keys(services).find((service) => {
      if (services[service].container_name !== undefined) return services[service].container_name === container;
      const prefix = `${project}-${service}-`;
      return container.startsWith(prefix) && /^\d+$/.test(container.slice(prefix.length));
    });
    if (name === undefined) return undefined;
    return { name, runsOnce: Object.values(services).some(({ depends_on }) => depends_on?.[name]?.condition === 'service_completed_successfully') };
  }

  /**
   * The services, as `project/service`, that are off now and start only after a container that runs once, such as a
   * migration, and that container has not finished in this run.
   */
  servicesBehindRunOnce(): string[] {
    const { name: project, services } = this.project;
    // `services` can lack a dependency, because Compose allows an optional one that is not in the file.
    const dependencies = new Map(Object.entries(services).map(([service, { depends_on }]) => [service, Object.entries(depends_on ?? {})]));
    const states = new Map<string, ComposeContainerProgress['state'][]>();
    for (const [container, { state }] of this.containers) {
      const service = this.serviceOf(container)?.name;
      if (service !== undefined) states.set(service, [...(states.get(service) ?? []), state]);
    }
    const isOn = (service: string) => states.get(service)?.every((state) => ON.has(state)) ?? false;
    const hasFinished = (service: string) => states.get(service)?.every((state) => state === 'finished') ?? false;
    const waitsForRunOnce = (service: string): boolean =>
      (dependencies.get(service) ?? []).some(([dependency, { condition }]) =>
        (condition === 'service_completed_successfully' && !hasFinished(dependency)) || waitsForRunOnce(dependency));
    return Object.keys(services).filter((service) => !isOn(service) && waitsForRunOnce(service)).map((service) => `${project}/${service}`);
  }

  snapshot(): Omit<ComposeProgressFrame, 'seq'> {
    return { images: this.imageSnapshots(), containers: this.containerSnapshots() };
  }

  private imageSnapshots(): ComposeImageProgress[] {
    const now = this.now();
    const images = [...this.images].filter(([, { text }]) => text !== 'Skipped');
    const lastMove = Math.max(0, ...images.map(([, image]) => image.movedAt));
    return images.map(([id, image]) => {
      const state = imageState(image);
      const isDone = state === 'downloaded' || state === 'failed';
      // Docker downloads three layers at a time, so an image can wait for its turn while others get data.
      const movedAt = Math.max(image.movedAt, this.waitedForTurnAt, state === 'waiting' ? lastMove : 0);
      return { name: imageName(id), state, ...downloadedPart(image, state === 'downloaded'), stillMs: isDone ? 0 : Math.max(0, now - movedAt) };
    });
  }

  private containerSnapshots(): ComposeContainerProgress[] {
    const now = this.now();
    const services = new Map<string, string[]>(Object.entries(this.project.services).flatMap(([service, { scale, deploy }]) =>
      ((scale ?? deploy?.replicas) === 0 ? [] : [[service, []]])));
    const others: string[] = [];
    for (const container of this.containers.keys()) {
      const service = this.serviceOf(container)?.name;
      const siblings = service === undefined ? undefined : services.get(service);
      (siblings ?? others).push(container);
    }
    const rows = [...services].flatMap(([service, containers]) =>
      (containers.length > 1 ? containers.sort().map((container) => [container, container] as const) : [[service, containers.at(0)] as const]));
    return [...rows, ...others.map((container) => [container, container] as const)].map(([name, container]) => {
      const progress = container === undefined ? undefined : this.containers.get(container);
      return { name, state: progress?.state ?? 'not_started', sinceMs: progress ? Math.max(0, now - progress.since) : 0 };
    });
  }
}

function imageState({ text, layers }: Image): ComposeImageProgress['state'] {
  if (text === 'Error') return 'failed';
  if (text === 'Pulled') return 'downloaded';
  const all = [...layers.values()];
  if (all.length === 0) return 'hidden';
  if (all.every((layer) => layer.done)) return 'unpacking';
  return all.some((layer) => layer.downloading) ? 'downloading' : 'waiting';
}

/**
 * Docker names the size of a layer only once it downloads it. Until every size is known, the part that is done is
 * counted as if the other layers were as large as the average, so that the bar does not start almost full.
 */
function downloadedPart({ layers }: Image, downloaded: boolean): Pick<ComposeImageProgress, 'bytes' | 'totalBytes' | 'fraction'> {
  const all = [...layers.values()];
  const sized = all.filter((layer) => layer.size > 0);
  const unknown = all.filter((layer) => layer.size === 0 && !layer.done).length;
  const bytes = sized.reduce((sum, layer) => sum + layer.bytes, 0);
  const size = sized.reduce((sum, layer) => sum + layer.size, 0);
  const fraction = downloaded ? 1 : size === 0 ? 0 : (bytes / size) * (sized.length / (sized.length + unknown));
  return { bytes, totalBytes: unknown === 0 && size > 0 ? size : null, fraction: Math.min(1, fraction) };
}
