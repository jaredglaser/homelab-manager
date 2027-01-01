import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ChevronRight } from 'lucide-react';
import { getIconUrl, FALLBACK_ICON_URL } from '@/lib/utils/icon-resolver';
import { RowName } from '@/components/ui/datatable/RowName';
import ContainerStateChip from '@/components/docker/ContainerStateChip';
import { usePulseIndicator } from '@/hooks/usePulseIndicator';
import type { DockerContainerTableRow } from '@/types/docker';

function ContainerNameCell({
  row,
  expanded,
}: Readonly<{
  row: DockerContainerTableRow;
  expanded: boolean;
}>) {
  const { inventory, iconSlug, isStale } = row;

  const [iconError, setIconError] = useState(false);

  const iconUrl = getIconUrl(iconSlug ?? null, inventory.image);

  useEffect(() => {
    setIconError(false);
  }, [iconUrl]);

  const lastChartRow = row.chartData?.at(-1);
  const lastUpdated = lastChartRow ? new Date(lastChartRow.time) : undefined;
  const lastUpdatedMs = lastUpdated?.getTime() ?? 0;
  const { indicatorRef, pingRef, dotRef } = usePulseIndicator(lastUpdatedMs, isStale);
  const indicatorColor = isStale ? 'var(--indicator-late)' : 'var(--indicator-active)';

  return (
    <>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon-sm" tabIndex={-1} className="text-foreground max-sm:-mx-1.5">
          <ChevronRight
            size={16}
            className={`transition-transform duration-200 ${expanded ? 'rotate-90' : ''}`}
          />
        </Button>

        {/* Pulse indicator: for running and restarting containers with data */}
        {(inventory.state === 'running' || inventory.state === 'restarting') && (
          <div
            ref={indicatorRef}
            className="relative w-2 h-2 shrink-0"
            title={lastUpdated ? `Last updated: ${lastUpdated.toLocaleTimeString()}` : 'No data yet'}
          >
            <div
              ref={pingRef}
              className="absolute inset-0 rounded-full opacity-0 will-change-[transform,opacity]"
              style={{ backgroundColor: indicatorColor }}
            />
            <div
              ref={dotRef}
              className="absolute inset-0 rounded-full transition-colors duration-300"
              style={{ backgroundColor: indicatorColor }}
            />
          </div>
        )}
        {inventory.state !== 'running' && (
          <ContainerStateChip state={inventory.state} compact />
        )}

        <img
          src={iconError ? FALLBACK_ICON_URL : iconUrl}
          alt=""
          className="w-5 h-5 shrink-0"
          onError={() => setIconError(true)}
        />
        <RowName>{inventory.name}</RowName>
      </div>
    </>
  );
}

export default ContainerNameCell;
