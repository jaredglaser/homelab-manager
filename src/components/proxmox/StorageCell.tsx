import { memo } from 'react';
import { NarrowStatusDot } from '@/components/ui/datatable/NarrowStatusDot';
import { RowName } from '@/components/ui/datatable/RowName';

interface StorageCellProps {
  name: string;
  type: string;
  active: boolean;
}

export const StorageCell = memo(function StorageCell({ name, type, active }: StorageCellProps) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <NarrowStatusDot status={active ? 'active' : 'inactive'} active={active} />
      <RowName>{name}</RowName>
      <span className="text-xs text-muted-foreground">({type})</span>
    </div>
  );
});
