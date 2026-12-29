import { createContext, useContext } from 'react';
import type { ColumnVisibilityState } from '@tanstack/react-table';

export interface DataTableLayout {
  /** Holds `false` for each column the chosen metric group hides. Empty when every group shows. */
  groupVisibility: ColumnVisibilityState;
  /** Whether the metric columns are wide enough for a sparkline beside the number. */
  sparklinesFit: boolean;
}

/** The layout of the DataTable around a component, or null outside any table. */
export const DataTableLayoutContext = createContext<DataTableLayout | null>(null);

export function useSparklinesFit(): boolean {
  return useContext(DataTableLayoutContext)?.sparklinesFit ?? false;
}
