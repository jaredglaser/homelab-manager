import { memo } from 'react';
import { NameWithNarrowStatus } from '@/components/ui/datatable/NameWithNarrowStatus';

const GUEST_DOTS: Partial<Record<string, 'on' | 'paused' | 'suspended'>> = { running: 'on', paused: 'paused', suspended: 'suspended' };

interface GuestCellProps {
  vmid: number;
  name: string;
  status: string;
}

export const GuestCell = memo(function GuestCell({ vmid, name, status }: GuestCellProps) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <NameWithNarrowStatus
        name={name}
        status={status}
        dot={GUEST_DOTS[status] ?? 'off'}
        prefix={<span className="text-muted-foreground tabular-nums">{vmid}</span>}
      />
    </div>
  );
});
