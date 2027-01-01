import { useState, useRef, useMemo, useCallback, useContext, useEffect, type ReactNode } from 'react';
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
} from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';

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

interface ColumnFit {
  sparklines: boolean;
  narrow: boolean;
}

type TableColumnDef<TRow extends RowData> = ColumnDef<DataTableFeatures, TRow, unknown>;

/** What TanStack Table uses for a column without a size. */
const DEFAULT_COLUMN_SIZE = 150;

/**
 * The smallest width of a column in pixels, and whether the column grows into free space.
 */
function columnWidth<TRow extends RowData>({ meta, size = DEFAULT_COLUMN_SIZE }: TableColumnDef<TRow>, fit: ColumnFit): { least: number; grows: boolean } {
  if (meta?.minWidth !== undefined) {
    return { least: (fit.narrow ? meta.minWidthNarrow : undefined) ?? meta.minWidth, grows: true };
  }
  if (meta?.sizeCompact !== undefined && meta?.sizeFull !== undefined) {
    if (fit.sparklines) return { least: meta.sizeFull, grows: false };
    return { least: (fit.narrow ? meta.sizeNarrow : undefined) ?? meta.sizeCompact, grows: false };
  }
  return { least: size, grows: false };
}

function neededWidth<TRow extends RowData>(columns: TableColumnDef<TRow>[], fit: ColumnFit): number {
  return columns.reduce((sum, col) => sum + columnWidth(col, fit).least, 0);
}

/** The width that the metric group with the widest columns needs, so that changing the group doesn't change the look of the rows. */
function widestGroupWidth<TRow extends RowData>(columns: TableColumnDef<TRow>[], metricGroups: MetricGroup[] = []): number {
  const normal = { sparklines: false, narrow: false };
  const grouped = new Set(metricGroups.flatMap((group) => group.columnIds));
  const inGroup = (group: MetricGroup) => columns.filter(({ id }) => id !== undefined && group.columnIds.includes(id));
  const always = columns.filter(({ id }) => id === undefined || !grouped.has(id));
  return neededWidth(always, normal) + Math.max(0, ...metricGroups.map((group) => neededWidth(inGroup(group), normal)));
}

function sparklinesFitIn<TRow extends RowData>(columns: TableColumnDef<TRow>[], tableWidth: number): boolean {
  return tableWidth >= Math.max(SPARKLINE_MIN_WIDTH, neededWidth(columns, { sparklines: true, narrow: false }));
}

function buildGridTemplate<TRow extends RowData>(columns: TableColumnDef<TRow>[], fit: ColumnFit): string {
  return columns
    .map((col) => {
      const { least, grows } = columnWidth(col, fit);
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
  toolbarActions,
}: Readonly<DataTableProps<TRow>>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const [isMobile, setIsMobile] = useState(false);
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
    scrollRef.current = el;
    if (!el || !measuresItself) return;
    // A row can be wider than the visible part of the table. Panels below a row, such as the details of an opened container, use this variable as their max width.
    const observer = new ResizeObserver(([entry]) => {
      el.style.setProperty('--table-visible-width', `${entry.contentRect.width}px`);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      scrollRef.current = null;
    };
  }, [measuresItself]);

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
  const narrow = inheritedLayout?.narrow ?? (isMobile && containerWidth < widestGroupWidth(columns, metricGroups));
  const effectiveColumnVisibility = useMemo<ColumnVisibilityState>(
    () => {
      const visibility: ColumnVisibilityState = { ...columnVisibility, ...groupVisibility };
      for (const { id, meta } of columns) {
        if (narrow && id !== undefined && meta?.hiddenWhenNarrow) visibility[id] = false;
      }
      return visibility;
    },
    [columns, narrow, columnVisibility, groupVisibility],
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
  const visibleColumns = table.getVisibleLeafColumns().map((col) => col.columnDef);
  const sparklinesFit = inheritedLayout?.sparklinesFit ?? sparklinesFitIn(visibleColumns, containerWidth);
  const layout = useMemo<DataTableLayout>(() => ({ groupVisibility, sparklinesFit, narrow }), [groupVisibility, sparklinesFit, narrow]);
  const sparklinesVisible = sparklinesFit && showSparklines;
  const gridTemplate = useMemo(() => buildGridTemplate(visibleColumns, { sparklines: sparklinesVisible, narrow }), [visibleColumns, sparklinesVisible, narrow]);

  const defaultEstimateSize = useCallback(() => DEFAULT_ROW_HEIGHT, []);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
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
        <div className="flex items-center justify-center flex-1 text-muted-foreground py-12">
          No data
        </div>
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex flex-col flex-1 min-h-0" data-narrow-table={narrow || undefined}>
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
                        className={`px-3 narrow-table:px-1.5 narrow-table:first:pl-3 py-2 font-semibold text-sm whitespace-nowrap select-none ${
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
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${virtualRow.start}px)`,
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
      className={`group grid narrow-table:items-center border-t border-border hover:bg-(--row-hover-tint) hover:shadow-[inset_0_0_0_1px_var(--row-hover-ring)] transition-[background-color,box-shadow] duration-150 ${canExpand ? 'cursor-pointer' : ''} ${customClass}`}
      style={{ gridTemplateColumns: gridTemplate }}
      onClick={canExpand ? () => row.toggleExpanded() : undefined}
      onKeyDown={canExpand ? (e) => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); row.toggleExpanded(); } } : undefined}
      {...extraAttributes}
    >
      {row.getVisibleCells().map((cell) => (
        <div key={cell.id} className="px-3 py-2 narrow-table:px-1.5 narrow-table:first:pl-3 narrow-table:text-sm">
          {flexRender(cell.column.columnDef.cell, cell.getContext())}
        </div>
      ))}
    </div>
  );
}
