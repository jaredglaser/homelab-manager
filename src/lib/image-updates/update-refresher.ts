import type { DockerContainerEventUpsertRow } from '@/lib/database/repositories/docker-container-event-repository';
import type { ImageUpdateCheckRepository, ImageUpdateCheckRow } from '@/lib/database/repositories/image-update-check-repository';
import { abortableSleep } from '@/lib/utils/abortable-sleep';
import { checkAndPersistImage } from './check-run';
import { parseImageRef } from './image-ref';
import { RETRY_FAILED_CHECK_AFTER_MS } from './refresher-config';
import { groupStackContainersByImage, type StackImageGroup } from './snapshot-groups';
import { imageUpdateBroadcastService } from '@/lib/stacks/image-update-broadcast-service';

const LOOK_FOR_FAILED_CHECKS_EVERY_MS = 2 * 60_000;
const MAX_WAIT_FOR_ONE_IMAGE_MS = 10 * 60_000;
const RETRY_AFTER_GIVING_UP_MS = 60 * 60_000;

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

interface StoredFailure {
  errorAt: number;
  retryAt: number;
}

const keyOf = ({ host, stack, image }: { host: string; stack: string; image: string }) => JSON.stringify([host, stack, image]);

function registryOf(group: StackImageGroup): string {
  try {
    return parseImageRef(group.image).registry;
  } catch {
    return group.image;
  }
}

/**
 * Checks every image once per interval. The next full check runs one interval after the newest persisted checked_at, so
 * restarts do not reset its phase. In between it checks images again whose check failed, because a page does not wait
 * when a registry refuses its request.
 */
export class ImageUpdateRefresher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private started = false;
  private nextFullCheckAt = 0;
  private readonly stopping = new AbortController();
  /** Failures this refresher stored itself. Any other failed row comes from a page and is checked again soon. */
  private readonly ownFailures = new Map<string, StoredFailure>();

  constructor(private readonly deps: ImageUpdateRefresherDeps) {}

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
    this.stopping.abort();
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Checks every image. Returns null when a previous check is still running. */
  async tick(): Promise<RefreshTickResult | null> {
    if (this.running) return null;
    this.running = true;
    try {
      return await this.checkAll();
    } finally {
      this.running = false;
    }
  }

  private schedule(): void {
    if (this.stopping.signal.aborted) return;
    const untilFullCheck = Math.max(0, this.nextFullCheckAt - Date.now());
    this.timer = setTimeout(() => void this.wake(), Math.min(untilFullCheck, LOOK_FOR_FAILED_CHECKS_EVERY_MS));
  }

  private async wake(): Promise<void> {
    this.timer = null;
    try {
      if (Date.now() >= this.nextFullCheckAt) {
        this.nextFullCheckAt = Date.now() + this.deps.intervalMs;
        await this.tick();
      } else {
        await this.checkFailedAgain();
      }
    } catch (err) {
      console.error('[image-updates] background check failed:', err);
    } finally {
      this.schedule();
    }
  }

  private async checkAll(): Promise<RefreshTickResult> {
    const groups = groupStackContainersByImage(await this.deps.loadContainers());
    // An empty snapshot is far more likely an ingestion failure (agent down,
    // snapshot read glitch) than a truthful "no compose containers exist";
    // deleteMissing([]) would wipe every row including etags.
    if (groups.length === 0) {
      console.error('[image-updates] container snapshot has no compose containers; skipping the refresh and keep-list cleanup');
      return { checked: 0, changed: 0, failed: 0 };
    }
    // Before the checks, which can take minutes: a page may store rows for a new stack in that time.
    await this.deps.repo.deleteMissing(groups.map(({ host, stack, image }) => ({ host, stack, image })));
    this.ownFailures.clear();
    return await this.checkGroups(groups);
  }

  private async checkFailedAgain(): Promise<void> {
    const due = new Set((await this.deps.repo.getAll()).filter((row) => this.isRetryDue(row)).map(keyOf));
    if (due.size === 0) return;
    const groups = groupStackContainersByImage(await this.deps.loadContainers());
    await this.checkGroups(groups.filter((group) => due.has(keyOf(group))));
  }

  private isRetryDue(row: ImageUpdateCheckRow): boolean {
    if (row.error === null) return false;
    const errorAt = row.lastErrorAt?.getTime() ?? 0;
    const own = this.ownFailures.get(keyOf(row));
    return Date.now() >= (own?.errorAt === errorAt ? own.retryAt : errorAt + RETRY_FAILED_CHECK_AFTER_MS);
  }

  private async checkGroups(groups: StackImageGroup[]): Promise<RefreshTickResult> {
    const totals: RefreshTickResult = { checked: 0, changed: 0, failed: 0 };
    const startedAt = Date.now();
    const byRegistry = new Map<string, StackImageGroup[]>();
    for (const group of groups) {
      const registry = registryOf(group);
      byRegistry.set(registry, [...(byRegistry.get(registry) ?? []), group]);
    }
    const runs = await Promise.allSettled(
      Array.from(byRegistry, ([registry, ofRegistry]) => this.checkOneByOne(registry, ofRegistry, startedAt, totals)),
    );
    for (const run of runs) if (run.status === 'rejected') throw run.reason;
    return totals;
  }

  private async checkOneByOne(registry: string, groups: StackImageGroup[], startedAt: number, totals: RefreshTickResult): Promise<void> {
    let gaveUp = false;
    for (const group of groups) {
      let canWaitMs = gaveUp ? 0 : MAX_WAIT_FOR_ONE_IMAGE_MS;
      while (!this.stopping.signal.aborted) {
        // Read each time: a page or a manual check can store a result while this loop runs or waits.
        const rows = await this.deps.repo.getByStack(group.host, group.stack);
        const prior = rows.find((row) => row.image === group.image) ?? null;
        if (prior?.error === null && prior.checkedAt.getTime() >= startedAt) break;

        const now = new Date();
        const outcome = await checkAndPersistImage(group, prior, this.deps.repo, now, { waitsUpToMs: canWaitMs });
        if (outcome.askAgainAfterMs !== undefined) {
          canWaitMs -= outcome.askAgainAfterMs;
          console.info(`[image-updates] ${registry} refuses more requests, going on in ${Math.ceil(outcome.askAgainAfterMs / 1000)}s`);
          await abortableSleep(outcome.askAgainAfterMs, this.stopping.signal).catch(() => undefined);
          continue;
        }

        if (outcome.summary.error === null) {
          totals.checked++;
        } else {
          totals.failed++;
          gaveUp ||= outcome.refused === true;
          const retryAt = outcome.refused ? now.getTime() + RETRY_AFTER_GIVING_UP_MS : Infinity;
          this.ownFailures.set(keyOf(group), { errorAt: now.getTime(), retryAt });
        }
        if (outcome.changed) {
          totals.changed++;
          await imageUpdateBroadcastService.publish([{ stack: group.stack, host: group.host, image: group.image }]);
        }
        break;
      }
    }
  }
}
