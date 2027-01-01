import {
  tableFeatures,
  metaHelper,
  columnVisibilityFeature,
  columnSizingFeature,
  columnResizingFeature,
  rowSortingFeature,
  rowExpandingFeature,
  createSortedRowModel,
  createExpandedRowModel,
} from '@tanstack/react-table';

/** The layout keys a column may carry. A column with `minWidth` grows into free space. A metric column has a fixed
 *  width instead: `sizeFull` with sparklines, `sizeCompact` without. The `Narrow` sizes are for a table
 *  that has too little room for the others. */
export interface DataTableColumnMeta {
  minWidth?: number;
  minWidthNarrow?: number;
  sizeCompact?: number;
  sizeNarrow?: number;
  sizeFull?: number;
  /** Leaves the column out of a narrow table. */
  hiddenWhenNarrow?: boolean;
}

/**
 * Shared TanStack Table v9 feature set for every DataTable in the app.
 *
 * Features gate which APIs exist (and which code is bundled): only the
 * capabilities the app's tables actually use are registered:
 * column visibility (mobile metric groups), sizing/resizing (grid layout),
 * sorting (zfs/proxmox), and expanding (docker/zfs tree data + detail
 * panels). Filtering, pagination, grouping, pinning, selection, and
 * aggregation are intentionally absent; DataTable's `enableFiltering` prop
 * was dead, as no caller ever enabled it.
 *
 * Row model factories live on the features object in v9 (not as table
 * options), which is what enables the tree-shaking.
 */
export const dataTableFeatures = tableFeatures({
  columnVisibilityFeature,
  columnSizingFeature,
  columnResizingFeature,
  rowSortingFeature,
  rowExpandingFeature,
  sortedRowModel: createSortedRowModel(),
  expandedRowModel: createExpandedRowModel(),
  columnMeta: metaHelper<DataTableColumnMeta>(),
});

export type DataTableFeatures = typeof dataTableFeatures;
