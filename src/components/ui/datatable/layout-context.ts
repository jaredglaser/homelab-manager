import { createContext, useContext } from 'react';
import type { ColumnVisibilityState } from '@tanstack/react-table';

export interface DataTableLayout {
  /** Holds `false` for each column that is hidden because it is not in the chosen metric group. Empty when all groups show. */
  groupVisibility: ColumnVisibilityState;
  /** Whether the metric columns are wide enough for a sparkline beside the number. */
  sparklinesFit: boolean;
  /** The element that scrolls the rows. A nested table has no scrollbar of its own, so it moves with the outer table's. */
  scroller: HTMLElement | null;
}

/** The layout of the DataTable around a component, or null outside any table. */
export const DataTableLayoutContext = createContext<DataTableLayout | null>(null);

export function useSparklinesFit(): boolean {
  return useContext(DataTableLayoutContext)?.sparklinesFit ?? false;
}
