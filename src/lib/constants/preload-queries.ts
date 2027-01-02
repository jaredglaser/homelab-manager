import { getHistoricalDockerStats } from '@/data/docker/functions'
import { getHistoricalZFSStats } from '@/data/zfs/functions'
import { getHistoricalProxmoxStats } from '@/data/proxmox/functions'

export const DOCKER_PRELOAD_KEY = ['preload', 'docker-stats'] as const
export const ZFS_PRELOAD_KEY = ['preload', 'zfs-stats'] as const
export const PROXMOX_PRELOAD_KEY = ['preload', 'proxmox-stats'] as const

export const PRELOAD_STALE_TIME = 30_000

// The small graphs show the last 35 seconds, plus 10 seconds of padding. The page loads no more than that for all
// containers together, because a reply over 32 MB fails. An opened container loads its own longer history.
export const DOCKER_SPARKLINE_BUFFER_SECONDS = 45

export function preloadDockerStats() {
  return getHistoricalDockerStats({ data: { seconds: DOCKER_SPARKLINE_BUFFER_SECONDS } })
}

export function preloadZFSStats() {
  return getHistoricalZFSStats({ data: { seconds: 90 } })
}

export function preloadProxmoxStats() {
  return getHistoricalProxmoxStats({ data: { seconds: 120 } })
}
