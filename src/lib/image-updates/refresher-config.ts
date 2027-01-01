import { serverEnv } from '@/lib/config/env';

/** Nobody asks a registry about an image again sooner than this after a failed check, except with Check for updates. */
export const RETRY_FAILED_CHECK_AFTER_MS = 60_000;

export interface ImageUpdateRefresherConfig {
  intervalMs: number;
}

export function loadImageUpdateRefresherConfig(): ImageUpdateRefresherConfig {
  return { intervalMs: serverEnv.IMAGE_UPDATE_REFRESH_INTERVAL_MS };
}

/** Rows older than twice the interval are stale enough for reads to fall back to live checks. */
export function staleThresholdMs(config: ImageUpdateRefresherConfig): number {
  return config.intervalMs * 2;
}
