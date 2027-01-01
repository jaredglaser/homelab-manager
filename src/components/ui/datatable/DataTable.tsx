import { useState, useRef, useMemo, useCallback, useContext, useEffect, useLayoutEffect, type ReactNode } from 'react';
import {
  useTable,
  flexRender,
  type ColumnDef,
  type ExpandedState,
  type SortingState,
  type ColumnSizingState,
  type ColumnVisibilityState,
  type Row,
  type RowData,
  type Column,
} from '@tanstack/react-table';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';

import { dataTableFeatures, type DataTableFeatures } from '@/components/ui/datatable/tableFeatures';

import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { ArrowUp, ArrowDown } from 'lucide-react';
import { DataTableToolbar } from '@/components/ui/datatable/DataTableToolbar';
import { DataTableLayoutContext, type DataTableLayout } from '@/components/ui/datatable/layout-context';
import { MOBILE_BREAKPOINT } from '@/lib/constants/breakpoints';
import { useGeneralSettings } from '@/hooks/useSettings';

export interface MetricGroup {
  label: string;
  columnIds: [string, ...string[]];
  icon?: ReactNode;
}

type ExpansionControl =
  | { expandedState?: never; onExpandedChange?: never }
  | { expandedState: ExpandedState; onExpandedChange: (e: ExpandedState) => void };

export type DataTableProps<TRow extends RowData> = {
  data: TRow[];
  columns: ColumnDef<DataTableFeatures, TRow, unknown>[];
  getRowId: (row: TRow) => string;

  /** Sub-row accessor for tree data expansion */
  getSubRows?: (row: TRow) => TRow[] | undefined;
  /** Render a detail panel below an expanded row */
  renderDetailPanel?: (row: TRow) => ReactNode;

  /** Estimated height of each row in pixels (default: 41) */
  estimateRowHeight?: (index: number) => number;
  /** Number of rows to render beyond the visible area (default: 10) */
  overscan?: number;

  /** Show column headers (default: true). Set false for a nested table, one in another table's detail panel.
   *  The outer table's headers then stand above the nested rows too, so the nested table copies the outer
   *  table's visible columns and column widths. */
  showHeader?: boolean;
  /** Enable column sorting (default: true) */
  enableSorting?: boolean;
  /** Enable column resizing (default: true) */
  enableColumnResizing?: boolean;
  /** Enable column visibility toggling (default: true) */
  enableColumnVisibility?: boolean;

  /** Metric groups for responsive column toggling */
  metricGroups?: MetricGroup[];

  /** Max height for the scroll container (px). Rows beyond this scroll. */
  maxHeight?: number;
  /** Custom class name for each row based on its data */
  rowClassName?: (row: TRow) => string;
  /** Custom HTML attributes for each row based on its data. Restricted to `data-*` / `aria-*`
   *  so callers cannot clobber load-bearing props like `className`, `onClick`, or `role`. */
  rowAttributes?: (row: TRow) => Record<`data-${string}` | `aria-${string}`, string>;
  /** Shown instead of the rows when `data` is empty (default: "No data") */
  emptyMessage?: ReactNode;
  /** The table scrolls back to the top when this changes, such as the text its rows are filtered by. */
  scrollToTopKey?: string;
  /** Toolbar actions rendered above the table */
  toolbarActions?: ReactNode;
} & ExpansionControl;

const ALL_GROUPS_VISIBLE: ColumnVisibilityState = {};
const DEFAULT_ROW_HEIGHT = 41;
const DEFAULT_OVERSCAN = 20;
/** Tables below this threshold use `contentVisibility: 'auto'` instead of virtualization,
 * letting the browser natively skip layout/paint for off-screen rows. This also preserves
 * Collapse animations on nested detail panels. Virtualized rows use instant show/hide
 * to avoid layout conflicts with `contain: layout style`. */
const VIRTUALIZATION_THRESHOLD = 150;

/** A table that measures itself shows no sparklines below this width in pixels, and starts later if its columns need more room (`sparklinesFitIn`). At this width, six metric columns with sparklines leave 348 px for the name. */
export const SPARKLINE_MIN_WIDTH = 1428;

type TableColumn<TRow extends RowData> = Column<typeof dataTableFeatures, TRow, unknown>;

/**
 * The smallest width of a column in pixels, and whether the column grows into free space.
 */
function columnWidth<TRow extends RowData>(col: TableColumn<TRow>, sparklinesVisible: boolean): { least: number; grows: boolean } {
  const meta = col.columnDef.meta;
  if (meta?.minWidth !== undefined) return { least: meta.minWidth, grows: true };
  if (meta?.sizeCompact !== undefined && meta?.sizeFull !== undefined) {
    return { least: sparklinesVisible ? meta.sizeFull : meta.sizeCompact, grows: false };
  }
  return { least: col.getSize(), grows: false };
}

function sparklinesFitIn<TRow extends RowData>(columns: TableColumn<TRow>[], tableWidth: number): boolean {
  const neededWidth = columns.reduce((sum, col) => sum + columnWidth(col, true).least, 0);
  return tableWidth >= Math.max(SPARKLINE_MIN_WIDTH, neededWidth);
}

function buildGridTemplate<TRow extends RowData>(columns: TableColumn<TRow>[], sparklinesVisible: boolean): string {
  return columns
    .map((col) => {
      const { least, grows } = columnWidth(col, sparklinesVisible);
      return grows ? `minmax(${least}px, 1fr)` : `${least}px`;
    })
    .join(' ');
}

/**
 * Generic data table component with TanStack Table v8 column management,
 * contained virtualization via useVirtualizer, CSS Grid layout, sticky header,
 * expansion support (tree data and detail panels), and MUI Collapse animation.
 */

export function DataTable<TRow extends RowData>({
  data,
  columns,
  getRowId,
  getSubRows,
  renderDetailPanel,
  expandedState: controlledExpanded,
  onExpandedChange,
  estimateRowHeight,
  overscan = DEFAULT_OVERSCAN,
  showHeader = true,
  enableSorting = true,
  enableColumnResizing = true,
  enableColumnVisibility = true,
  metricGroups,
  maxHeight,
  rowClassName,
  rowAttributes,
  emptyMessage = 'No data',
  scrollToTopKey,
  toolbarActions,
}: Readonly<DataTableProps<TRow>>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const virtualListRef = useRef<HTMLDivElement>(null);
  const ownScrollerRef = useRef<HTMLDivElement>(null);

  const [isMobile, setIsMobile] = useState(false);
  const [ownScroller, setOwnScroller] = useState<HTMLDivElement | null>(null);
  const [virtualListTop, setVirtualListTop] = useState(0);
  const [lastFocusedRowId, setLastFocusedRowId] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [activeMetricGroupIndex, setActiveMetricGroupIndex] = useState(0);
  const [sorting, setSorting] = useState<SortingState>([]);
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>({});
  const [columnVisibility, setColumnVisibility] = useState<ColumnVisibilityState>({});
  const [internalExpanded, setInternalExpanded] = useState<ExpandedState>({});
  const { general: { showSparklines } } = useGeneralSettings();
  const surroundingLayout = useContext(DataTableLayoutContext);
  const inheritedLayout = showHeader ? null : surroundingLayout;
  const measuresItself = inheritedLayout === null;

  useEffect(() => {
    if (!measuresItself) return;
    const el = containerRef.current;
    if (!el) return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        const width = entry.contentRect.width;
        setIsMobile(width < MOBILE_BREAKPOINT);
        setContainerWidth(width);
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [measuresItself]);

  const attachScroller = useCallback((el: HTMLDivElement | null) => {
    if (!el || !measuresItself) return;
    ownScrollerRef.current = el;
    setOwnScroller(el);
    // A row can be wider than the visible part of the table. Panels below a row, such as the details of an opened container, use this variable as their max width.
    const observer = new ResizeObserver(([entry]) => {
      el.style.setProperty('--table-visible-width', `${entry.contentRect.width}px`);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      ownScrollerRef.current = null;
      setOwnScroller(null);
    };
  }, [measuresItself]);

  useLayoutEffect(() => {
    ownScrollerRef.current?.scrollTo({ top: 0 });
  }, [scrollToTopKey]);

  /**
   * On mobile, hide every metric column outside the active group. The "name" column
   * is in no group, so it stays visible.
   */
  const ownGroupVisibility = useMemo<ColumnVisibilityState>(() => {
    if (!isMobile || !metricGroups || metricGroups.length === 0) return ALL_GROUPS_VISIBLE;

    const activeGroup = metricGroups[activeMetricGroupIndex] ?? metricGroups[0];
    const activeIds = new Set(activeGroup.columnIds);

    const hidden: ColumnVisibilityState = {};
    for (const group of metricGroups) {
      for (const colId of group.columnIds) {
        if (!activeIds.has(colId)) {
          hidden[colId] = false;
        }
      }
    }
    return hidden;
  }, [isMobile, metricGroups, activeMetricGroupIndex]);

  const groupVisibility = inheritedLayout?.groupVisibility ?? ownGroupVisibility;
  const effectiveColumnVisibility = useMemo<ColumnVisibilityState>(
    () => ({ ...columnVisibility, ...groupVisibility }),
    [columnVisibility, groupVisibility],
  );

  const expanded = controlledExpanded ?? internalExpanded;
  const setExpanded = useCallback(
    (updater: ExpandedState | ((old: ExpandedState) => ExpandedState)) => {
      const next = typeof updater === 'function' ? updater(expanded) : updater;
      if (onExpandedChange) {
        onExpandedChange(next);
      } else {
        setInternalExpanded(next);
      }
    },
    [expanded, onExpandedChange],
  );

  const table = useTable({
    features: dataTableFeatures,
    data,
    columns,
    getRowId,
    getSubRows,
    state: {
      sorting,
      columnSizing,
      columnVisibility: effectiveColumnVisibility,
      expanded,
    },
    onSortingChange: setSorting,
    onColumnSizingChange: setColumnSizing,
    onColumnVisibilityChange: setColumnVisibility,
    onExpandedChange: setExpanded,
    // v9 auto-resets expansion on every data change (createCoreRowModel →
    // autoResetExpanded → onExpandedChange({})); the docker/zfs tables churn
    // data every second via the WebSocket, which would collapse expanded rows and echo
    // toggles into the persisted settings atoms. autoResetExpanded: false opts
    // out of the reset while keeping the expanded row model active
    // (manualExpanding would bypass expansion entirely).
    autoResetExpanded: false,
    // v9's toggleExpanded refuses to expand rows where getCanExpand is false
    // (default: has subRows). Detail panels must be expandable even on
    // childless rows, so allow expansion when either source applies.
    getRowCanExpand: (row) => row.subRows.length > 0 || renderDetailPanel != null,
    enableSorting,
    enableColumnResizing,
    enableHiding: enableColumnVisibility,
    columnResizeMode: 'onChange',
  });

  const { rows } = table.getRowModel();
  const isVirtualized = rows.length > VIRTUALIZATION_THRESHOLD;
  const visibleColumns = table.getVisibleLeafColumns();
  const sparklinesFit = inheritedLayout?.sparklinesFit ?? sparklinesFitIn(visibleColumns, containerWidth);
  const scroller = inheritedLayout?.scroller ?? ownScroller;
  const layout = useMemo<DataTableLayout>(() => ({ groupVisibility, sparklinesFit, scroller }), [groupVisibility, sparklinesFit, scroller]);
  const sparklinesVisible = sparklinesFit && showSparklines;
  const gridTemplate = useMemo(() => buildGridTemplate(visibleColumns, sparklinesVisible), [visibleColumns, sparklinesVisible]);

  const defaultEstimateSize = useCallback(() => DEFAULT_ROW_HEIGHT, []);

  // Rows above this table can open and close, which moves it inside the scroller.
  useLayoutEffect(() => {
    const list = virtualListRef.current;
    const content = scroller?.firstElementChild;
    if (!isVirtualized || !list || !scroller || !content) return;
    const measure = () => setVirtualListTop(Math.round(list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [isVirtualized, scroller]);

  const rangeExtractor = useCallback((range: Range) => {
    const kept = new Set(defaultRangeExtractor(range));
    rows.forEach((row, index) => {
      // Removing an opened row would throw away the state of its details, such as the chosen metrics.
      if (renderDetailPanel && row.getIsExpanded()) kept.add(index);
      // Tab and Shift+Tab go to the next row in the page, so the neighbors of the last focused row stay too.
      if (row.id === lastFocusedRowId) [index - 1, index, index + 1].forEach((near) => { if (rows[near]) kept.add(near); });
    });
    return [...kept].sort((x, y) => x - y);
  }, [rows, renderDetailPanel, lastFocusedRowId]);

  const virtualizer = useVirtualizer({
    enabled: isVirtualized,
    count: rows.length,
    getScrollElement: () => scroller,
    scrollMargin: virtualListTop,
    rangeExtractor,
    estimateSize: estimateRowHeight ?? defaultEstimateSize,
    overscan,
    getItemKey: (index) => rows[index]?.id ?? String(index),
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  const toolbar = (
    <DataTableToolbar
      metricGroups={metricGroups}
      activeGroupIndex={activeMetricGroupIndex}
      onGroupChange={setActiveMetricGroupIndex}
      isMobile={isMobile}
    >
      {toolbarActions}
    </DataTableToolbar>
  );

  if (rows.length === 0) {
    return (
      <div ref={containerRef} className="flex flex-col flex-1 min-h-0">
        {toolbar}
        <div className="flex items-center justify-center flex-1 text-muted-foreground px-4 py-12">
          {emptyMessage}
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex flex-col flex-1 min-h-0">
      {toolbar}

      <DataTableLayoutContext value={layout}>
        {/* Scrollable container: header + body scroll horizontally together */}
        <div ref={attachScroller} className="overflow-y-auto overflow-x-auto flex-1 min-h-0" style={{ scrollbarGutter: (isVirtualized && measuresItself) || maxHeight ? 'stable' : undefined, maxHeight: maxHeight ?? undefined }}>
          {/* This grid makes every row as wide as all its columns together. Without it, a row is as wide as the visible part of the table, and `content-visibility: auto` hides the cells that stick out, even after scrolling sideways. */}
          <div className="grid" style={{ gridTemplateColumns: gridTemplate }}>
            <div className="col-span-full min-w-0">
              {/* Sticky header: inside scroll container so it tracks horizontal scroll */}
              {showHeader && (
                <div
                  className="grid border-b border-border bg-background sticky top-0 z-10"
                  style={{ gridTemplateColumns: gridTemplate }}
                >
                  {table.getHeaderGroups().map((headerGroup) =>
                    headerGroup.headers.map((header) => (
                      <div
                        key={header.id}
                        className={`px-3 py-2 font-semibold text-sm whitespace-nowrap select-none ${
                          header.column.getCanSort() ? 'cursor-pointer hover:bg-accent' : ''
                        }`}
                        onClick={header.column.getToggleSortingHandler()}
                        role={header.column.getCanSort() ? 'button' : undefined}
                        tabIndex={header.column.getCanSort() ? 0 : undefined}
                        onKeyDown={
                          header.column.getCanSort()
                            ? (e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  header.column.toggleSorting();
                                }
                              }
                            : undefined
                        }
                      >
                        {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                      {header.column.getIsSorted() === 'asc' && <ArrowUp size={14} className="inline-block ml-1 align-text-bottom" />}
                      {header.column.getIsSorted() === 'desc' && <ArrowDown size={14} className="inline-block ml-1 align-text-bottom" />}
                      </div>
                    )),
                  )}
                </div>
              )}
              {isVirtualized ? (
                <div
                  ref={virtualListRef}
                  style={{
                    height: totalSize,
                    width: '100%',
                    position: 'relative',
                  }}
                >
                  {virtualItems.map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    const isExpanded = row.getIsExpanded();
                    const hasDetailPanel = renderDetailPanel != null;

                    return (
                      <div
                        key={virtualRow.key}
                        data-index={virtualRow.index}
                        ref={virtualizer.measureElement}
                        onFocus={() => setLastFocusedRowId(row.id)}
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${virtualRow.start - virtualListTop}px)`,
                          contain: 'layout style',
                        }}
                      >
                        <DataTableRow
                          row={row}
                          gridTemplate={gridTemplate}
                          rowClassName={rowClassName}
                          rowAttributes={rowAttributes}
                          hasDetailPanel={hasDetailPanel}
                        />
                        {hasDetailPanel && (() => {
                          const panel = renderDetailPanel(row.original);
                          if (panel == null || !isExpanded) return null;
                          return (
                            <div className="border-t border-border">
                              {panel}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div>
                  {rows.map((row) => {
                    const isExpanded = row.getIsExpanded();
                    const hasDetailPanel = renderDetailPanel != null;

                    return (
                      <div key={row.id} style={{ contentVisibility: 'auto', containIntrinsicSize: `auto ${DEFAULT_ROW_HEIGHT}px` }}>
                        <DataTableRow
                          row={row}
                          gridTemplate={gridTemplate}
                          rowClassName={rowClassName}
                          rowAttributes={rowAttributes}
                          hasDetailPanel={hasDetailPanel}
                        />
                        {hasDetailPanel && (() => {
                          const panel = renderDetailPanel(row.original);
                          if (panel == null) return null;
                          return (
                            <Collapsible open={isExpanded}>
                              <CollapsibleContent>
                                <div className="border-t border-border">
                                  {panel}
                                </div>
                              </CollapsibleContent>
                            </Collapsible>
                          );
                        })()}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </DataTableLayoutContext>
    </div>
  );
}

interface DataTableRowProps<TRow extends RowData> {
  row: Row<DataTableFeatures, TRow>;
  gridTemplate: string;
  rowClassName?: (row: TRow) => string;
  rowAttributes?: (row: TRow) => Record<`data-${string}` | `aria-${string}`, string>;
  hasDetailPanel?: boolean;
}

function DataTableRow<TRow extends RowData>({ row, gridTemplate, rowClassName, rowAttributes, hasDetailPanel }: Readonly<DataTableRowProps<TRow>>) {
  const customClass = rowClassName?.(row.original) ?? '';
  const extraAttributes = rowAttributes?.(row.original) ?? {};
  const canExpand = row.getCanExpand() || hasDetailPanel;

  return (
    <div
      role={canExpand ? 'button' : undefined}
      tabIndex={canExpand ? 0 : undefined}
      className={`group grid border-t border-border hover:bg-(--row-hover-tint) hover:shadow-[inset_0_0_0_1px_var(--row-hover-ring)] transition-[background-color,box-shadow] duration-150 ${canExpand ? 'cursor-pointer' : ''} ${customClass}`}
      style={{ gridTemplateColumns: gridTemplate }}
      onClick={canExpand ? () => row.toggleExpanded() : undefined}
      onKeyDown={canExpand ? (e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.toggleExpanded(); } } : undefined}
      {...extraAttributes}
    >
      {row.getVisibleCells().map((cell) => (
        <div key={cell.id} className="px-3 py-2">
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </div>
      ))}
    </div>
  );
}
