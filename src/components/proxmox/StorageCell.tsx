import { memo } from 'react';
import { NameWithNarrowStatus } from '@/components/ui/datatable/NameWithNarrowStatus';

interface StorageCellProps {
  name: string;
  type: string;
  active: boolean;
}

export const StorageCell = memo(function StorageCell({ name, type, active }: StorageCellProps) {
  return (
    <div className="flex items-center gap-2 min-w-0">
      <NameWithNarrowStatus name={name} status={active ? 'active' : 'inactive'} dot={active ? 'on' : 'off'} />
      <span className="text-xs text-muted-foreground">({type})</span>
    </div>
  );
});
