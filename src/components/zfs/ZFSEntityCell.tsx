import { memo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ChevronRight, Server } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import ZFSStateChip from '@/components/zfs/ZFSStateChip';
import type { ZfsDeviceState } from '@/lib/zfs/device-state';

interface ZFSEntityCellProps {
  name: string;
  entityType: 'host' | 'pool' | 'group' | 'vdev' | 'disk';
  indent: number;
  isExpanded?: boolean;
  canExpand?: boolean;
  badge?: { label: string; tooltip?: string };
  state?: ZfsDeviceState | null;
}

/**
 * Name cell for ZFS table rows. Renders an optional expand
 * chevron, the entity name (bold for hosts/pools), an optional chip badge,
 * and the state chip.
 */
const ZFSEntityCell = memo(function ZFSEntityCell({
  name,
  entityType,
  indent,
  isExpanded,
  canExpand,
  badge,
  state,
}: Readonly<ZFSEntityCellProps>) {
  const isBold = entityType === 'host' || entityType === 'pool';
  // The end of a disk's name is its serial number, which tells the disk to replace from others of the same model.
  const isBrokenDisk = entityType === 'disk' && state != null && state.tone !== 'ok';

  const chipEl = badge ? (
    <Badge variant="secondary">{badge.label}</Badge>
  ) : null;

  return (
    <div
      className="@container flex items-center gap-2 min-w-0"
      style={indent > 0 ? { paddingLeft: indent * 16 } : undefined}
    >
      {canExpand && (
        <ChevronRight
          size={entityType === 'host' ? 18 : 16}
          className={`shrink-0 transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`}
        />
      )}
      {entityType === 'host' && <Server size={18} />}
      <div className={cn('flex flex-1 items-center gap-x-2 gap-y-1 min-w-0', state?.tone !== 'ok' && 'flex-wrap')}>
        <div className="flex items-center gap-2 min-w-0">
          <span
            title={name}
            className={cn(
              isBrokenDisk ? 'wrap-anywhere' : 'truncate',
              isBold ? 'font-bold' : 'text-sm',
              entityType === 'group' && 'text-muted-foreground',
            )}
          >
            {name}
          </span>
          {badge?.tooltip ? (
            <Tooltip>
              <TooltipTrigger render={chipEl!} />
              <TooltipContent side="bottom">{badge.tooltip}</TooltipContent>
            </Tooltip>
          ) : (
            chipEl
          )}
        </div>
        {state && <ZFSStateChip state={state} />}
      </div>
    </div>
  );
});

export default ZFSEntityCell;
