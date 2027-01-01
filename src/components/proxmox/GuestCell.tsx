import { memo } from 'react';
import { NarrowStatusDot } from '@/components/ui/datatable/NarrowStatusDot';
import { RowName } from '@/components/ui/datatable/RowName';

interface GuestCellProps {
  vmid: number;
  name: string;
  status: string;
}

export const GuestCell = memo(function GuestCell({ vmid, name, status }: GuestCellProps) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <NarrowStatusDot status={status} active={status === 'running'} />
      <span className="text-muted-foreground tabular-nums">{vmid}</span>
      <RowName>{name}</RowName>
    </div>
  );
});
