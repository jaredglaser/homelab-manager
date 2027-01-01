import type { ImageUpdateSummary } from '@/types/image-updates';
import { loadCheckRepository, loadStackContainers } from './image-update-service';
import { groupStackContainersByImage } from './snapshot-groups';
import { checkAndPersistImage } from './check-run';
import { imageUpdateBroadcastService, type ImageUpdateChangedEvent } from '@/lib/stacks/image-update-broadcast-service';

export interface ManualCheckResult {
  summaries: ImageUpdateSummary[];
  checked: number;
  failed: number;
}

/** One manual check per (host, stack) at a time; concurrent callers join the running one. */
interface InFlightRun {
  promise: Promise<ManualCheckResult>;
  generation: number;
  image: string | undefined;
  beforeUpdate: boolean;
}
const inFlight = new Map<string, InFlightRun>();
const generations = new Map<string, number>();

/**
 * Bumps the per-stack check generation: in-flight runs started before the bump
 * are stale, so a scheduled post-update check chains after them instead of
 * joining a run that read the pre-update snapshot.
 */
export function bumpCheckGeneration(host: string, stack: string): void {
  const key = host + '/' + stack;
  generations.set(key, (generations.get(key) ?? 0) + 1);
}

const wasChecked = (summary: ImageUpdateSummary) => summary.error === null && !summary.notFromRegistry;

function scopeResult(result: ManualCheckResult, image: string | undefined): ManualCheckResult {
  if (image === undefined) return result;
  const summaries = result.summaries.filter((summary) => summary.image === image);
  return {
    summaries,
    checked: summaries.filter(wasChecked).length,
    failed: summaries.filter((summary) => summary.error !== null).length,
  };
}

/** beforeUpdate asks for the quick check that Update images waits for, which reads only the start of a long tag list. */
export async function runManualImageUpdateCheck(stack: string, host: string, image?: string, beforeUpdate = false): Promise<ManualCheckResult> {
  const key = host + '/' + stack;
  const generation = generations.get(key) ?? 0;
  const existing = inFlight.get(key);
  const answersThisCall = (run: InFlightRun) =>
    run.generation === generation && (run.image === undefined || run.image === image) && (!run.beforeUpdate || beforeUpdate);
  if (existing && answersThisCall(existing)) {
    return scopeResult(await existing.promise, image);
  }
  if (existing) {
    // A stale-generation or different-scope run: let it settle, then run fresh.
    await existing.promise.catch(() => {});
  }
  const current = inFlight.get(key);
  if (current && answersThisCall(current)) {
    return scopeResult(await current.promise, image);
  }
  const run = performCheck(stack, host, image, beforeUpdate).finally(() => {
    if (inFlight.get(key)?.promise === run) inFlight.delete(key);
  });
  inFlight.set(key, { promise: run, generation, image, beforeUpdate });
  return scopeResult(await run, image);
}

async function performCheck(stack: string, host: string, image: string | undefined, beforeUpdate: boolean): Promise<ManualCheckResult> {
  const containers = await loadStackContainers(stack, host);
  const groups = groupStackContainersByImage(containers);
  const target = image === undefined ? groups : groups.filter((group) => group.image === image);

  const repo = await loadCheckRepository();
  const rows = await repo.getByStack(host, stack);
  const rowsByImage = new Map(rows.map((row) => [row.image, row]));
  const now = new Date();

  const outcomes = await Promise.all(
    target.map((group) => checkAndPersistImage(group, rowsByImage.get(group.image) ?? null, repo, now, { beforeUpdate })),
  );

  const changedEvents: ImageUpdateChangedEvent[] = [];
  for (const outcome of outcomes) {
    if (outcome.changed) {
      changedEvents.push({ stack, host, image: outcome.summary.image });
    }
  }
  if (changedEvents.length > 0) {
    await imageUpdateBroadcastService.publish(changedEvents);
  }

  const summaries = outcomes.map((outcome) => ({ ...outcome.summary, checkedAt: now.toISOString() }));
  summaries.sort((a, b) => a.image.localeCompare(b.image));
  return {
    summaries,
    checked: summaries.filter(wasChecked).length,
    failed: summaries.filter((summary) => summary.error !== null).length,
  };
}
