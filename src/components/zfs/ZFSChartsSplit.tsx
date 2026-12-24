import { useCallback, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useAtom } from 'jotai';
import { ResizableGroup, ResizableHandle, ResizablePanel, useIsResizing, usePanelRef } from '@/components/ui/resizable';
import { zfsChartsShareAtom } from '@/hooks/browserLayout';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { MOBILE_BREAKPOINT } from '@/lib/constants/breakpoints';

const ROOM_FOR_BAR = `(min-width: ${MOBILE_BREAKPOINT}px) and (min-height: 700px)`;
const GROUP_ID = 'zfs-split';
const CHARTS_ID = 'zfs-charts';
const CHARTS_MIN_PX = 160;

interface ZFSChartsSplitProps {
  table: ReactNode;
  /** Null while there is no pool to chart, which leaves the table the whole space. */
  charts: ReactNode | null;
}

export default function ZFSChartsSplit({ table, charts }: Readonly<ZFSChartsSplitProps>) {
  const hasRoom = useMediaQuery(ROOM_FOR_BAR);
  const hasBar = hasRoom && charts !== null;
  const [share, setShare] = useAtom(zfsChartsShareAtom);
  const isResizing = useIsResizing(GROUP_ID);
  const tablePanel = usePanelRef();
  const chartsPanel = usePanelRef();
  const chartsContent = useRef<HTMLDivElement>(null);

  const fit = useCallback(() => {
    if (isResizing || !tablePanel.current || !chartsPanel.current || !chartsContent.current) return;
    const space = tablePanel.current.getSize().inPixels + chartsPanel.current.getSize().inPixels;
    if (share === null) {
      const allRows = chartsContent.current.offsetHeight;
      const drawn = [...chartsContent.current.querySelectorAll<HTMLElement>('[data-slot=zfs-pool-chart]')];
      const oneRow = allRows - (drawn.at(-1)!.offsetTop - drawn[0].offsetTop);
      // `space` sums two rounded heights, so without `floor` half of it can flip between two values on every frame.
      chartsPanel.current.resize(Math.min(allRows, Math.max(oneRow, Math.floor(space / 2))));
    } else {
      // The library closes a panel that gets too small, but only the user may close the charts.
      const isTooSmall = share > 0 && (space * share) / 100 < CHARTS_MIN_PX;
      chartsPanel.current.resize(isTooSmall ? CHARTS_MIN_PX : `${share}%`);
    }
  }, [isResizing, share, tablePanel, chartsPanel]);

  useLayoutEffect(() => {
    if (!hasBar) return;
    const observer = new ResizeObserver(fit);
    observer.observe(chartsContent.current!);
    return () => observer.disconnect();
  }, [hasBar, fit]);

  return (
    <>
      {/* One tree for both layouts, so crossing the limit does not remount the table. */}
      <ResizableGroup
        id={GROUP_ID}
        orientation="vertical"
        className={hasRoom ? 'flex-1 min-h-0' : 'block! h-auto! shrink-0'}
        onLayoutChanged={(layout, { isUserInteraction }) => {
          if (isUserInteraction) setShare(() => (chartsPanel.current?.isCollapsed() ? 0 : layout[CHARTS_ID]));
        }}
      >
        <ResizablePanel id="zfs-table" panelRef={tablePanel} onResize={fit} minSize="12.5rem" className="flex flex-col">
          {table}
        </ResizablePanel>
        {hasBar && (
          <>
            <ResizableHandle aria-label="Resize the charts" disableDoubleClick onDoubleClick={() => setShare(() => null)} />
            {/* Closed, the panel is as tall as the charts' title. */}
            <ResizablePanel
              id={CHARTS_ID}
              panelRef={chartsPanel}
              onResize={fit}
              minSize={CHARTS_MIN_PX}
              collapsible
              collapsedSize="3.25rem"
              className={share === 0 ? 'overflow-hidden!' : undefined}
            >
              <div ref={chartsContent}>{charts}</div>
            </ResizablePanel>
          </>
        )}
      </ResizableGroup>
      {!hasRoom && charts !== null && <div className="mt-6">{charts}</div>}
    </>
  );
}
