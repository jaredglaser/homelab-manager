import { cn } from '@/lib/utils/cn';
import type { ContainerState } from '@/types/docker-inventory';

interface Props {
  state: ContainerState;
  /** In a narrow window only the dot is visible, so that the name beside it has room. */
  compact?: boolean;
}

export default function ContainerStateChip({ state, compact = false }: Readonly<Props>) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium"
      data-testid="container-state-chip"
      data-state={state}
    >
      <StateIndicator state={state} />
      <span className={cn('text-muted-foreground', compact && 'max-md:sr-only')}>{state}</span>
    </span>
  );
}

function StateIndicator({ state }: { state: ContainerState }) {
  if (state === 'running') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full bg-indicator-active"
        aria-label="running"
      />
    );
  }

  if (state === 'restarting') {
    // Without steps, this one dot makes the browser draw 60 frames a second for as long as it is on the page.
    return (
      <span
        className="inline-block w-2 h-2 rounded-full bg-warning animate-pulse [animation-timing-function:steps(12)]"
        aria-label="restarting"
      />
    );
  }

  if (state === 'paused') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full bg-info"
        aria-label="paused"
      />
    );
  }

  if (state === 'exited' || state === 'dead') {
    return (
      <span
        className="inline-block w-2 h-2 rounded-full bg-(--text-disabled)"
        aria-label={state}
      />
    );
  }

  // created, removing, unknown: outlined dot
  return (
    <span
      className="inline-block w-2 h-2 rounded-full border border-(--action-disabled)"
      aria-label={state}
    />
  );
}
