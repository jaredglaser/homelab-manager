import { cn } from '@/lib/utils/cn';
import type { ContainerState } from '@/types/docker-inventory';

/** The name and dot of each container state, for every place that shows one. The counts above the Docker table follow this order. */
export const CONTAINER_STATES: Record<ContainerState, { label: string; dotClass: string }> = {
  running: { label: 'running', dotClass: cn('bg-indicator-active') },
  exited: { label: 'stopped', dotClass: cn('bg-(--text-disabled)') },
  dead: { label: 'stopped', dotClass: cn('bg-(--text-disabled)') },
  // Without steps, this one dot makes the browser draw 60 frames a second for as long as it is on the page.
  restarting: { label: 'restarting', dotClass: cn('bg-warning animate-pulse [animation-timing-function:steps(12)]') },
  paused: { label: 'paused', dotClass: cn('bg-info') },
  created: { label: 'not started', dotClass: cn('border border-(--action-disabled)') },
  removing: { label: 'removing', dotClass: cn('border border-(--action-disabled)') },
  unknown: { label: 'unknown', dotClass: cn('border border-(--action-disabled)') },
};
