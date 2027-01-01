import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
import { isIncomplete, type ImageUpdateCheckRepository, type ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';
import { checkAndPersistImage } from './check-run';
import { parseImageRef } from './image-ref';
import { groupStackContainersByImage, type StackImageGroup } from './snapshot-groups';
import { imageUpdateBroadcastService } from '@/lib/stacks/image-update-broadcast-service';

const LOOK_FOR_FAILED_CHECKS_EVERY_MS = 60_000;
const FIRST_PAUSE_MS = 60_000;
const PAUSE_GROWTH = 4;

export interface ImageUpdateRefresherDeps {
  repo: ImageUpdateCheckRepository;
  loadContainers: () => Promise<DockerContainerEventUpsertRow[]>;
  intervalMs: number;
}

export interface RefreshTickResult {
  checked: number;
  changed: number;
  failed: number;
}

const keyOf = ({ host, stack, image }: { host: string; stack: string; image: string }) => JSON.stringify([host, stack, image]);

function registryOf(image: string): string {
  try {
    return parseImageRef(image).registry;
  } catch {
    return image;
  }
}

/** Pauses that grow each time, so that a registry or image that never answers gets about six tries in twelve hours. */
class GrowingPauses {
  private readonly pauses = new Map<string, { count: number; until: number }>();

  constructor(private readonly longestMs: number) {}

  extend(key: string, firstPauseMs: number): void {
    const count = (this.pauses.get(key)?.count ?? 0) + 1;
    const pauseMs = Math.min(firstPauseMs * PAUSE_GROWTH ** (count - 1), this.longestMs);
    this.pauses.set(key, { count, until: Date.now() + pauseMs });
  }

  end(key: string): void {
    this.pauses.delete(key);
  }

  isPaused(key: string): boolean {
    return Date.now() < (this.pauses.get(key)?.until ?? 0);
  }

  nextEnd(): number {
    return Math.min(...Array.from(this.pauses.values(), ({ until }) => until).filter((until) => until > Date.now()));
  }
}

/**
 * Checks every image once per interval. The next full check runs one interval after the newest persisted checked_at, so
 * restarts do not reset its phase. In between it repeats checks that failed or got only part of an answer, also those
 * of pages, which do not wait when a registry refuses a request.
 */
export class ImageUpdateRefresher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private started = false;
  private stopped = false;
  private nextFullCheckAt = 0;
  private fullCheckStartedAt = 0;
  /** Images the full check has no answer for yet, because their registry refuses requests. */
  private readonly unanswered = new Set<string>();
  private readonly registryPauses: GrowingPauses;
  private readonly imagePauses: GrowingPauses;

  constructor(private readonly deps: ImageUpdateRefresherDeps) {
    this.registryPauses = new GrowingPauses(deps.intervalMs);
    this.imagePauses = new GrowingPauses(deps.intervalMs);
  }

  /** Idempotent. The first full check runs at once when rows are missing or stale. Does not wait for it. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const rows = await this.deps.repo.getAll();
      const cutoff = Date.now() - this.deps.intervalMs;
      const stale = rows.length === 0 || rows.some((row) => row.checkedAt.getTime() < cutoff);
      const newest = Math.max(...rows.map((row) => row.checkedAt.getTime()));
      this.nextFullCheckAt = stale ? Date.now() : newest + this.deps.intervalMs;
      this.schedule();
    } catch (err) {
      this.started = false;
      throw err;
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Starts a full check. Returns null when a check is still running. */
  async tick(): Promise<RefreshTickResult | null> {
    return await this.runAlone(async () => {
      const groups = groupStackContainersByImage(await this.deps.loadContainers());
      // An empty snapshot is far more likely an ingestion failure (agent down,
      // snapshot read glitch) than a truthful "no compose containers exist";
      // deleteMissing([]) would wipe every row including etags.
      if (groups.length === 0) {
        console.error('[image-updates] container snapshot has no compose containers; skipping the refresh and keep-list cleanup');
        return { checked: 0, changed: 0, failed: 0 };
      }
      await this.deps.repo.deleteMissing(groups.map(({ host, stack, image }) => ({ host, stack, image })));
      this.fullCheckStartedAt = Date.now();
      this.unanswered.clear();
      for (const group of groups) this.unanswered.add(keyOf(group));
      return await this.checkGroups(groups);
    });
  }

  private async goOn(): Promise<void> {
    await this.runAlone(async () => {
      const repeat = (await this.deps.repo.getAll()).filter((row) => this.needsRepeat(row) && !this.isPaused(row)).map(keyOf);
      if (repeat.length === 0 && this.unanswered.size === 0) return;
      const wanted = new Set([...repeat, ...this.unanswered]);
      const groups = groupStackContainersByImage(await this.deps.loadContainers()).filter((group) => wanted.has(keyOf(group)));
      const running = new Set(groups.map(keyOf));
      for (const key of this.unanswered) if (!running.has(key)) this.unanswered.delete(key);
      await this.checkGroups(groups);
    });
  }

  private async runAlone<T>(check: () => Promise<T>): Promise<T | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await check();
    } finally {
      this.running = false;
    }
  }

  private schedule(): void {
    if (this.stopped) return;
    const wakeAt = Math.min(this.nextFullCheckAt, this.registryPauses.nextEnd(), Date.now() + LOOK_FOR_FAILED_CHECKS_EVERY_MS);
    this.timer = setTimeout(() => void this.wake(), Math.max(0, wakeAt - Date.now()));
  }

  private async wake(): Promise<void> {
    this.timer = null;
    try {
      if (Date.now() >= this.nextFullCheckAt) {
        this.nextFullCheckAt = Date.now() + this.deps.intervalMs;
        await this.tick();
      } else {
        await this.goOn();
      }
    } catch (err) {
      console.error('[image-updates] background check failed:', err);
    } finally {
      this.schedule();
    }
  }

  private needsRepeat(row: ImageUpdateCheckRow): boolean {
    const failedAt = row.lastErrorAt?.getTime() ?? 0;
    return (row.error !== null || isIncomplete(row)) && Date.now() >= failedAt + FIRST_PAUSE_MS;
  }

  private isPaused(target: { host: string; stack: string; image: string }): boolean {
    return this.registryPauses.isPaused(registryOf(target.image)) || this.imagePauses.isPaused(keyOf(target));
  }

  private async checkGroups(groups: StackImageGroup[]): Promise<RefreshTickResult> {
    const totals: RefreshTickResult = { checked: 0, changed: 0, failed: 0 };
    const byRegistry = new Map<string, StackImageGroup[]>();
    for (const group of groups) {
      const registry = registryOf(group.image);
      byRegistry.set(registry, [...(byRegistry.get(registry) ?? []), group]);
    }
    const runs = await Promise.allSettled(
      Array.from(byRegistry, ([registry, ofRegistry]) => this.checkUntilRefused(registry, ofRegistry, totals)),
    );
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
    return totals;
  }

  private async checkUntilRefused(registry: string, groups: StackImageGroup[], totals: RefreshTickResult): Promise<void> {
    for (const group of groups) {
      if (this.stopped || this.registryPauses.isPaused(registry)) return;
      const key = keyOf(group);
      if (this.imagePauses.isPaused(key)) continue;

      // Read per image: a page or a manual check can store a result since the last look.
      const rows = await this.deps.repo.getByStack(group.host, group.stack);
      const prior = rows.find((row) => row.image === group.image) ?? null;
      const hasAnswer = prior?.error === null && !isIncomplete(prior);
      if (hasAnswer && (!this.unanswered.has(key) || prior.checkedAt.getTime() >= this.fullCheckStartedAt)) {
        this.unanswered.delete(key);
        continue;
      }

      const { summary, changed, refusedForMs } = await checkAndPersistImage(group, prior, this.deps.repo, new Date(), { keepWhenRefused: true });
      if (refusedForMs !== undefined) {
        this.registryPauses.extend(registry, refusedForMs);
        this.imagePauses.extend(key, refusedForMs);
        console.info(`[image-updates] ${registry} refuses more requests, its other images wait`);
      } else {
        this.registryPauses.end(registry);
        if (summary.error === null) this.imagePauses.end(key);
        else this.imagePauses.extend(key, FIRST_PAUSE_MS);
      }
      if (summary.error === null || refusedForMs === undefined) this.unanswered.delete(key);

      if (summary.error === null) totals.checked++;
      else totals.failed++;
      if (changed) {
        totals.changed++;
        await imageUpdateBroadcastService.publish([{ stack: group.stack, host: group.host, image: group.image }]);
      }
    }
  }
}
