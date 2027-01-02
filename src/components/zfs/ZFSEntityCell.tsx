import { memo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { RowName, RowNameWithEnd } from '@/components/ui/datatable/RowName';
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
    <Badge variant="secondary" className="narrow-table:order-1 narrow-table:max-w-full narrow-table:shrink @max-[6rem]:h-auto @max-[6rem]:bg-transparent @max-[6rem]:px-0"><span className="truncate">{badge.label}</span></Badge>
  ) : null;

  return (
    <div
      className="@container flex items-center gap-2 min-w-0"
      style={indent > 0 ? { paddingLeft: indent * 16 } : undefined}
    >
      {canExpand && (
        <ChevronRight
          size={entityType === 'host' ? 18 : 16}
          className={`shrink-0 @max-[6rem]:-mr-1.5 transition-transform duration-200 ${isExpanded ? 'rotate-90' : ''}`}
        />
      )}
      {entityType === 'host' && <Server size={18} className="shrink-0 max-[25rem]:hidden" />}
      <div className={cn('flex flex-1 items-center gap-x-2 gap-y-1 min-w-0', state?.tone !== 'ok' && 'flex-wrap', badge && 'narrow-table:flex-wrap')}>
        <div className={cn('flex items-center gap-2 min-w-0', badge && 'narrow-table:contents')}>
          {entityType === 'disk' && !isBrokenDisk ? (
            <RowNameWithEnd name={name} className="text-sm narrow-table:text-xs" />
          ) : (
            <RowName
              title={name}
              className={cn(
                isBrokenDisk && 'whitespace-normal wrap-anywhere',
                isBold ? 'font-bold' : 'text-sm narrow-table:text-xs',
                entityType === 'group' && 'text-muted-foreground',
              )}
            >
              {name}
            </RowName>
          )}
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
