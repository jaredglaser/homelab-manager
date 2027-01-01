import type { ComposeContainerProgress, ComposeImageProgress } from '@homelab-manager/agent/types/protocol';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import type { DeployAction } from '@/lib/deploy/types';

const MINUTE_MS = 60_000;

export const ACTION_LABELS: Record<DeployAction, string> = {
  deploy: 'Deploy',
  update: 'Image update',
  teardown: 'Teardown',
};

/** "45s", "2m 14s" or "1h 05m". */
export function formatElapsed(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  const twoDigits = (value: number) => String(value).padStart(2, '0');
  return minutes < 60 ? `${minutes}m ${twoDigits(seconds % 60)}s` : `${Math.floor(minutes / 60)}h ${twoDigits(minutes % 60)}m`;
}

/** In steps of 1000, as Docker counts. */
export function formatDownloadSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${Math.floor(bytes / 1e6)} MB`;
  return `${Math.floor(bytes / 1e3)} kB`;
}

/** An old agent downloads and starts in one step, so its phase would be wrong half of the time. */
export function deployStepText(progress: DeployProgress | null, action: DeployAction): string {
  if (progress && !progress.agentOutdated) {
    if (progress.phase === 'pull') return 'Downloading images';
    if (progress.phase === 'prepare' || progress.phase === 'up') return 'Starting containers';
  }
  return `${ACTION_LABELS[action]} in progress`;
}

export function outdatedAgentText(host: string): string {
  return `Update the agent on ${host} to see progress here.`;
}

export function imageProgressText({ state, bytes, totalBytes }: ComposeImageProgress): string {
  switch (state) {
    case 'hidden': return 'Downloading';
    case 'waiting':
    case 'downloading': {
      if (bytes === 0) return state === 'waiting' ? 'Waiting to download' : 'Downloading';
      return totalBytes === null ? formatDownloadSize(bytes) : `${formatDownloadSize(bytes)} of ${formatDownloadSize(totalBytes)}`;
    }
    case 'unpacking': return 'Unpacking';
    case 'downloaded': return 'Downloaded';
    case 'failed': return 'Download failed';
  }
}

export function hasKnownSize({ state, bytes, totalBytes }: ComposeImageProgress): boolean {
  return (state === 'downloading' || state === 'waiting') && bytes > 0 && totalBytes !== null;
}

/** Null for the first minute, because every download starts without numbers. */
export function hiddenText({ state, stillMs }: ComposeImageProgress): string | null {
  return state === 'hidden' && stillMs >= MINUTE_MS ? 'Docker does not show the progress of this download' : null;
}

/** Null while the download moves, or while nobody can tell. */
export function stillText({ state, stillMs }: ComposeImageProgress): string | null {
  if (stillMs < MINUTE_MS || (state !== 'downloading' && state !== 'waiting')) return null;
  return `No progress for ${Math.floor(stillMs / MINUTE_MS)} min`;
}

export function containerProgressText({ state, sinceMs }: ComposeContainerProgress): string {
  switch (state) {
    case 'not_started': return 'Not started yet';
    case 'replacing': return 'Being replaced';
    case 'starting': return 'Starting';
    case 'waiting_healthy': return `Waiting for its health check, ${formatElapsed(sinceMs)}`;
    case 'waiting_finished': return `Waiting until it has finished, ${formatElapsed(sinceMs)}`;
    case 'started': return 'Started';
    case 'running': return 'Already running';
    case 'healthy': return 'Healthy';
    case 'finished': return 'Finished';
    case 'removing': return 'Being removed';
    case 'removed': return 'Removed';
    case 'failed': return 'Failed';
  }
}
