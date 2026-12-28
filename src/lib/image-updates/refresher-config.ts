import { serverEnv } from '@/lib/config/env';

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
