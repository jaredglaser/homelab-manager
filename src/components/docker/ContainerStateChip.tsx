import { CONTAINER_STATES } from '@/lib/docker/container-state';
import { cn } from '@/lib/utils/cn';
import type { ContainerState } from '@/types/docker-inventory';

interface Props {
  state: ContainerState;
  /** In a narrow window only the dot is visible, as in the counts above the table. */
  compact?: boolean;
}

export default function ContainerStateChip({ state, compact }: Readonly<Props>) {
  return (
    <span
      className="inline-flex items-center gap-1.5 text-xs font-medium"
      data-testid="container-state-chip"
      data-state={state}
    >
      <StateDot state={CONTAINER_STATES[state]} />
      <span className={cn('text-muted-foreground', compact && 'max-md:sr-only')}>{CONTAINER_STATES[state].label}</span>
    </span>
  );
}

export function StateDot({ state }: { state: { dotClass: string } }) {
  return <span data-slot="state-dot" className={cn('inline-block size-2 shrink-0 rounded-full', state.dotClass)} />;
}
