import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils/cn';
import type { ZfsDeviceState } from '@/lib/zfs/device-state';

const TONES: Readonly<Record<ZfsDeviceState['tone'], { border: string; dot: string }>> = {
  ok: { border: 'border-transparent px-0 text-muted-foreground', dot: 'bg-indicator-active' },
  warning: { border: 'border-warning', dot: 'bg-warning' },
  error: { border: 'border-destructive', dot: 'bg-destructive' },
};

export default function ZFSStateChip({ state }: Readonly<{ state: ZfsDeviceState }>) {
  const tone = TONES[state.tone];
  return (
    <Badge variant="outline" title={state.label} className={cn('gap-1.5', tone.border)} data-testid="zfs-state-chip">
      <span className={cn('size-2 rounded-full', tone.dot)} />
      <span className={state.tone === 'ok' ? 'sr-only @2xs:not-sr-only' : undefined}>{state.label}</span>
    </Badge>
  );
}
