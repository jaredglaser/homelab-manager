import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils/cn';
import type { ZfsDeviceState } from '@/lib/zfs/device-state';

const PROBLEM_TONES = {
  warning: { border: 'border-warning', dot: 'bg-warning' },
  error: { border: 'border-destructive', dot: 'bg-destructive' },
} as const;

export default function ZFSStateChip({ state }: Readonly<{ state: ZfsDeviceState }>) {
  if (state.tone === 'ok') return <OnlineChip label={state.label} />;
  const tone = PROBLEM_TONES[state.tone];
  return (
    <Badge variant="outline" className={cn('gap-1.5', tone.border)} data-testid="zfs-state-chip">
      <span className={cn('size-2 rounded-full', tone.dot)} />
      <span>{state.label}</span>
    </Badge>
  );
}

/**
 * Gives way to the name beside it. Where the word does not fit, it wraps to a second line, which is cut off, so
 * only the dot is seen. In a narrow table the word is always hidden, so that all rows look the same.
 */
function OnlineChip({ label }: Readonly<{ label: string }>) {
  return (
    <span
      className="flex flex-wrap gap-x-1.5 h-4 min-w-2 shrink-9999 overflow-hidden text-xs font-medium text-muted-foreground"
      data-testid="zfs-state-chip"
    >
      <span className="flex h-4 items-center">
        <span className="size-2 rounded-full bg-indicator-active" />
      </span>
      <span className="sr-only @2xs:not-sr-only">{label}</span>
    </span>
  );
}
