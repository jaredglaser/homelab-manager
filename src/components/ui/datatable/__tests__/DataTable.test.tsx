import { describe, it, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { DataTable, SPARKLINE_MIN_WIDTH, type DataTableProps, type MetricGroup } from '../DataTable';
import type { ColumnDef } from '@tanstack/react-table';
import type { DataTableFeatures } from '@/components/ui/datatable/tableFeatures';
import * as useSettingsModule from '@/hooks/useSettings';

interface TestRow {
  id: string;
  name: string;
  value: number;
  children?: TestRow[];
}

const columns: ColumnDef<DataTableFeatures, TestRow, unknown>[] = [
  {
    id: 'name',
    accessorKey: 'name',
    header: 'Name',
    size: 200,
    meta: { minWidth: 200 },
  },
  {
    id: 'value',
    accessorKey: 'value',
    header: 'Value',
    size: 100,
  },
];

const testData: TestRow[] = [
  { id: '1', name: 'Alpha', value: 30 },
  { id: '2', name: 'Beta', value: 10 },
  { id: '3', name: 'Charlie', value: 20 },
];

function defaultProps(overrides?: Partial<DataTableProps<TestRow>>) {
  return {
    data: testData,
    columns,
    getRowId: (row) => row.id,
    ...overrides,
  } as DataTableProps<TestRow>;
}

/**
 * Mock element dimensions so useVirtualizer renders rows.
 * Happy-DOM returns 0 for getBoundingClientRect and clientHeight by default,
 * which causes the virtualizer to think the scroll area has no space.
 */
let origGetBCR: typeof HTMLElement.prototype.getBoundingClientRect;
const origDescriptors = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight'),
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight'),
  offsetHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
};

beforeEach(() => {
  origGetBCR = HTMLElement.prototype.getBoundingClientRect;

  HTMLElement.prototype.getBoundingClientRect = function () {
    return {
      x: 0, y: 0, width: 800, height: 600,
      top: 0, right: 800, bottom: 600, left: 0,
      toJSON: () => '',
    };
  };

  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return 600; },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() { return 600; },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { return 600; },
  });
});

afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = origGetBCR;

  if (origDescriptors.clientHeight) {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', origDescriptors.clientHeight);
  }
  if (origDescriptors.scrollHeight) {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origDescriptors.scrollHeight);
  }
  if (origDescriptors.offsetHeight) {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origDescriptors.offsetHeight);
  }
});

describe('DataTable', () => {
  it('renders header cells from column defs', () => {
    render(<DataTable {...defaultProps()} />);
    expect(screen.getByText('Name')).toBeTruthy();
    expect(screen.getByText('Value')).toBeTruthy();
  });

  it('renders data rows', () => {
    render(<DataTable {...defaultProps()} />);
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Beta')).toBeTruthy();
    expect(screen.getByText('Charlie')).toBeTruthy();
  });

  it('renders empty state when no data', () => {
    render(<DataTable {...defaultProps({ data: [] })} />);
    expect(screen.getByText('No data')).toBeTruthy();
    expect(screen.queryByText('Name')).toBeNull();
  });

  it('sorts rows when header is clicked', () => {
    render(<DataTable {...defaultProps()} />);

    const nameHeader = screen.getByText('Name');
    fireEvent.click(nameHeader);

    // After first click: ascending sort
    const cells = screen.getAllByText(/Alpha|Beta|Charlie/);
    const textOrder = cells.map((el) => el.textContent);
    expect(textOrder).toEqual(['Alpha', 'Beta', 'Charlie']);

    // Click again: descending sort
    fireEvent.click(nameHeader);
    const cellsDesc = screen.getAllByText(/Alpha|Beta|Charlie/);
    const descOrder = cellsDesc.map((el) => el.textContent);
    expect(descOrder).toEqual(['Charlie', 'Beta', 'Alpha']);
  });

  it('sorts by value column', () => {
    render(<DataTable {...defaultProps()} />);

    const valueHeader = screen.getByText('Value');
    fireEvent.click(valueHeader);

    // First click sorts ascending: 10, 20, 30
    const cells = screen.getAllByText(/^(10|20|30)$/);
    const order = cells.map((el) => el.textContent);
    // TanStack Table default first-click direction may vary; verify it is sorted
    const isAsc = order[0] === '10' && order[2] === '30';
    const isDesc = order[0] === '30' && order[2] === '10';
    expect(isAsc || isDesc).toBe(true);

    // Click again to reverse
    fireEvent.click(valueHeader);
    const cells2 = screen.getAllByText(/^(10|20|30)$/);
    const order2 = cells2.map((el) => el.textContent);
    if (isAsc) {
      expect(order2).toEqual(['30', '20', '10']);
    } else {
      expect(order2).toEqual(['10', '20', '30']);
    }
  });

  it('renders detail panel when row is expanded', () => {
    const renderDetail = (row: TestRow) => (
      <div data-testid={`detail-${row.id}`}>Detail for {row.name}</div>
    );

    const expandedState = { '1': true } as const;
    const onExpandedChange = mock(() => {});

    render(
      <DataTable
        {...defaultProps({
          renderDetailPanel: renderDetail,
          expandedState,
          onExpandedChange,
        })}
      />,
    );

    expect(screen.getByTestId('detail-1')).toBeTruthy();
    expect(screen.getByText('Detail for Alpha')).toBeTruthy();

    // Other rows should not have detail panels rendered (unmountOnExit)
    expect(screen.queryByTestId('detail-2')).toBeNull();
    expect(screen.queryByTestId('detail-3')).toBeNull();
  });

  it('renders toolbar actions', () => {
    render(
      <DataTable
        {...defaultProps({
          toolbarActions: <div data-testid="toolbar">Toolbar</div>,
        })}
      />,
    );

    expect(screen.getByTestId('toolbar')).toBeTruthy();
  });

  it('applies custom row class name', () => {
    const rowClassName = (row: TestRow) => (row.value > 20 ? 'highlight' : '');

    const { container } = render(
      <DataTable {...defaultProps({ rowClassName })} />,
    );

    const highlightedRows = container.querySelectorAll('.highlight');
    expect(highlightedRows.length).toBe(1);
  });

  it('renders sort indicators', () => {
    render(<DataTable {...defaultProps()} />);

    const nameHeader = screen.getByText('Name');
    fireEvent.click(nameHeader);

    const headerCell = nameHeader.closest('[role="button"]');
    expect(headerCell).toBeTruthy();
    const svg = headerCell!.querySelector('svg');
    expect(svg).toBeTruthy();
  });

  it('renders with sub-rows (tree data)', () => {
    const treeData: TestRow[] = [
      {
        id: 'parent',
        name: 'Parent',
        value: 100,
        children: [
          { id: 'child1', name: 'Child 1', value: 50 },
          { id: 'child2', name: 'Child 2', value: 50 },
        ],
      },
    ];

    render(
      <DataTable
        {...defaultProps({
          data: treeData,
          getSubRows: (row) => row.children,
          expandedState: true,
        })}
      />,
    );

    expect(screen.getByText('Parent')).toBeTruthy();
    expect(screen.getByText('Child 1')).toBeTruthy();
    expect(screen.getByText('Child 2')).toBeTruthy();
  });

  it('renders empty state with toolbar actions', () => {
    render(
      <DataTable
        {...defaultProps({
          data: [],
          toolbarActions: <div data-testid="toolbar">Actions</div>,
        })}
      />,
    );

    expect(screen.getByText('No data')).toBeTruthy();
    expect(screen.getByTestId('toolbar')).toBeTruthy();
  });

  it('disables sorting when enableSorting is false', () => {
    render(<DataTable {...defaultProps({ enableSorting: false })} />);

    const nameHeader = screen.getByText('Name');
    const headerCell = nameHeader.closest('[role="button"]');
    expect(headerCell).toBeNull();
  });

  it('uses virtualized rendering when row count exceeds threshold', () => {
    const manyRows: TestRow[] = Array.from({ length: 200 }, (_, i) => ({
      id: String(i),
      name: `Row ${i}`,
      value: i,
    }));

    const { container } = render(
      <DataTable {...defaultProps({ data: manyRows })} />,
    );

    // Should have absolute-positioned wrappers (virtualized)
    const absoluteRows = container.querySelectorAll('[style*="position: absolute"]');
    expect(absoluteRows.length).toBeGreaterThan(0);

    // Should NOT have content-visibility rows
    const cvRows = container.querySelectorAll('[style*="content-visibility: auto"]');
    expect(cvRows.length).toBe(0);
  });

  it('toggles expansion using internal state when no controlled expansion is provided', () => {
    const renderDetail = (row: TestRow) => (
      <div data-testid={`detail-${row.id}`}>Detail for {row.name}</div>
    );

    render(
      <DataTable
        {...defaultProps({
          renderDetailPanel: renderDetail,
        })}
      />,
    );

    // Initially no detail panels
    expect(screen.queryByTestId('detail-1')).toBeNull();

    // Click the first row to expand
    const firstRow = screen.getByText('Alpha').closest('[role="button"]')!;
    fireEvent.click(firstRow);

    expect(screen.getByTestId('detail-1')).toBeTruthy();
    expect(screen.getByText('Detail for Alpha')).toBeTruthy();
  });

  it('calls onExpandedChange when controlled expansion is provided', () => {
    const renderDetail = (row: TestRow) => (
      <div data-testid={`detail-${row.id}`}>Detail for {row.name}</div>
    );
    const onExpandedChange = mock(() => {});

    render(
      <DataTable
        {...defaultProps({
          renderDetailPanel: renderDetail,
          expandedState: {},
          onExpandedChange,
        })}
      />,
    );

    // Click the first row to trigger expansion
    const firstRow = screen.getByText('Alpha').closest('[role="button"]')!;
    fireEvent.click(firstRow);

    expect(onExpandedChange).toHaveBeenCalled();
  });

  it('hides non-active metric group columns on mobile', () => {
    // Mock ResizeObserver to report a narrow width
    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | null = null;

    globalThis.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {
        // Immediately fire with a narrow width (below 1024 MOBILE_BREAKPOINT)
        if (resizeCallback) {
          resizeCallback(
            [{ contentRect: { width: 800 } } as unknown as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        }
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const columnsWithGroups: typeof columns = [
      { id: 'name', accessorKey: 'name', header: 'Name', size: 200, meta: { minWidth: 200 } },
      { id: 'cpu', accessorFn: () => 1, header: 'CPU', size: 100 },
      { id: 'memory', accessorFn: () => 2, header: 'Memory', size: 100 },
    ];

    const metricGroups = [
      { label: 'CPU', columnIds: ['cpu'] as [string, ...string[]] },
      { label: 'Memory', columnIds: ['memory'] as [string, ...string[]] },
    ];

    try {
      render(
        <DataTable
          data={testData}
          columns={columnsWithGroups}
          getRowId={(row) => row.id}
          metricGroups={metricGroups}
        />,
      );

      // Active group is index 0 (CPU) by default, so Memory column should be hidden
      // The toolbar renders toggle buttons for each group, so "CPU" appears twice (toolbar + header).
      // Use getAllByText to confirm the CPU header column is present.
      expect(screen.getAllByText('CPU').length).toBeGreaterThanOrEqual(2); // toolbar button + header cell
      expect(screen.getByText('Name')).toBeTruthy();
      // Memory column header should not be rendered (column hidden).
      // The toolbar Memory toggle button still exists, so check that only 1 "Memory" element is found.
      const memoryElements = screen.getAllByText('Memory');
      expect(memoryElements.length).toBe(1); // toolbar button only, no header cell
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('renders detail panel in virtualized mode', async () => {
    const manyRows: TestRow[] = Array.from({ length: 200 }, (_, i) => ({
      id: String(i),
      name: `Row ${i}`,
      value: i,
    }));

    const renderDetail = (row: TestRow) => (
      <div data-testid={`detail-${row.id}`}>Detail for {row.name}</div>
    );

    await act(async () => {
      render(
        <DataTable
          {...defaultProps({
            data: manyRows,
            renderDetailPanel: renderDetail,
            expandedState: { '0': true },
            onExpandedChange: () => {},
          })}
        />,
      );
    });

    // First row should have its detail panel rendered since it's expanded and visible
    expect(screen.getByTestId('detail-0')).toBeTruthy();
    expect(screen.getByText('Detail for Row 0')).toBeTruthy();
  });

  it('gives a column with meta.minWidth the free space in the grid template', () => {
    const flexColumns: ColumnDef<DataTableFeatures, TestRow, unknown>[] = [
      {
        id: 'name',
        header: 'Name',
        cell: ({ row }) => row.original.name,
        meta: { minWidth: 200 },
      },
      {
        id: 'value',
        header: 'Value',
        cell: ({ row }) => String(row.original.value),
        // No meta.minWidth or meta.sizeCompact/sizeFull: falls through to col.getSize()px
        size: 100,
      },
    ];

    render(
      <DataTable
        data={testData}
        columns={flexColumns}
        getRowId={(row) => row.id}
      />,
    );

    // Find the header grid element
    const headers = document.querySelectorAll('[style*="grid-template-columns"]');
    expect(headers.length).toBeGreaterThan(0);
    const style = (headers[0] as HTMLElement).style.gridTemplateColumns;
    expect(style).toContain('minmax(200px, 1fr)');
    // No meta on value column: falls through to col.getSize()px = 100px
    expect(style).toContain('100px');
  });

  describe('a table inside the detail panel of another table', () => {
    const originalResizeObserver = globalThis.ResizeObserver;

    beforeEach(() => {
      globalThis.ResizeObserver = class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback([{ contentRect: { width: 800 } } as ResizeObserverEntry], this);
        }
        unobserve() {}
        disconnect() {}
      };
    });

    afterEach(() => {
      globalThis.ResizeObserver = originalResizeObserver;
    });

    const groupColumns: typeof columns = [
      { id: 'name', accessorKey: 'name', header: 'Name' },
      { id: 'cpu', header: 'CPU', cell: () => 'cpu value' },
      { id: 'memory', header: 'Memory', cell: () => 'memory value' },
    ];

    function renderNested(showHeader: boolean) {
      const inner = [{ id: 'inner', name: 'Inner', value: 1 }];
      render(
        <DataTable
          {...defaultProps({
            data: [testData[0]],
            columns: groupColumns,
            metricGroups: [
              { label: 'CPU group', columnIds: ['cpu'] },
              { label: 'Memory group', columnIds: ['memory'] },
            ],
            expandedState: { '1': true },
            onExpandedChange: () => {},
            renderDetailPanel: () => (
              <DataTable data={inner} columns={groupColumns} getRowId={(row) => row.id} showHeader={showHeader} />
            ),
          })}
        />,
      );
      return screen.getByText('Inner').closest('.group')!;
    }

    it('shows the metric group chosen above it when it has no header of its own', () => {
      const innerRow = renderNested(false);
      expect(innerRow.textContent).toBe('Innercpu value');

      fireEvent.click(screen.getByText('Memory group'));
      expect(innerRow.textContent).toBe('Innermemory value');
    });

    it('keeps its own columns when it has a header', () => {
      expect(renderNested(true).textContent).toBe('Innercpu valuememory value');
    });
  });

  describe('buildGridTemplate sparkline-aware column sizing', () => {
    // Compact and full sizes mirror what metric columns use in production.
    // Keep in sync with METRIC_COL_SIZE_COMPACT / METRIC_COL_SIZE_FULL in columns.tsx
    // if those constants are ever extracted.
    const SIZE_COMPACT = 115;
    const SIZE_FULL = 180;

    let sparklines = true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let settingsSpy: any;

    beforeEach(() => {
      settingsSpy = spyOn(useSettingsModule, 'useGeneralSettings').mockImplementation(() => ({
        general: { showSparklines: sparklines, useAbbreviatedUnits: false } as never,
        developer: {} as never,
        setUse12HourTime: () => {},
        setUpdateInterval: () => {},
        setShowSparklines: () => {},
        setUseAbbreviatedUnits: () => {},
        setLightPalette: () => {},
        setDockerDebugLogging: () => {},
        setDbFlushDebugLogging: () => {},
        setStreamDebugLogging: () => {},
      }));
    });

    afterEach(() => {
      settingsSpy.mockRestore();
    });

    const metricColumns: ColumnDef<DataTableFeatures, TestRow, unknown>[] = [
      {
        id: 'name',
        accessorKey: 'name',
        header: 'Name',
        meta: { minWidth: 200 },
      },
      {
        id: 'metric',
        header: 'Metric',
        cell: ({ row }) => String(row.original.value),
        meta: { sizeCompact: SIZE_COMPACT, sizeFull: SIZE_FULL },
      },
    ];

    function getGridTemplate(container: HTMLElement): string {
      const grids = container.querySelectorAll('[style*="grid-template-columns"]');
      expect(grids.length).toBeGreaterThan(0);
      return (grids[0] as HTMLElement).style.gridTemplateColumns;
    }

    it('uses sizeCompact when containerWidth < SPARKLINE_MIN_WIDTH (even with showSparklines=true)', () => {
      sparklines = true;
      const originalResizeObserver = globalThis.ResizeObserver;
      let resizeCallback: ResizeObserverCallback | null = null;

      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe() {
          if (resizeCallback) {
            resizeCallback(
              [{ contentRect: { width: SPARKLINE_MIN_WIDTH - 1 } } as unknown as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          }
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;

      try {
        const { container } = render(
          <DataTable
            data={testData}
            columns={metricColumns}
            getRowId={(row) => row.id}
          />,
        );

        const style = getGridTemplate(container);
        expect(style).toContain(`${SIZE_COMPACT}px`);
        expect(style).not.toContain(`${SIZE_FULL}px`);
      } finally {
        globalThis.ResizeObserver = originalResizeObserver;
      }
    });

    it('uses sizeFull when containerWidth >= SPARKLINE_MIN_WIDTH and showSparklines=true', () => {
      sparklines = true;
      const originalResizeObserver = globalThis.ResizeObserver;
      let resizeCallback: ResizeObserverCallback | null = null;

      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe() {
          if (resizeCallback) {
            resizeCallback(
              [{ contentRect: { width: SPARKLINE_MIN_WIDTH } } as unknown as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          }
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;

      try {
        const { container } = render(
          <DataTable
            data={testData}
            columns={metricColumns}
            getRowId={(row) => row.id}
          />,
        );

        const style = getGridTemplate(container);
        expect(style).toContain(`${SIZE_FULL}px`);
        expect(style).not.toContain(`${SIZE_COMPACT}px`);
      } finally {
        globalThis.ResizeObserver = originalResizeObserver;
      }
    });

    it('uses sizeCompact while the columns with sparklines need more room than the table has', () => {
      sparklines = true;
      const originalResizeObserver = globalThis.ResizeObserver;
      const sixMetrics = Array.from({ length: 6 }, (_, i) => ({ ...metricColumns[1], id: `metric${i}` }));
      const wideColumns = [metricColumns[0], { id: 'status', header: 'Status', size: 150 }, ...sixMetrics];
      const neededWidth = 200 + 150 + 6 * SIZE_FULL;
      const templateAt = (width: number) => {
        globalThis.ResizeObserver = class {
          constructor(private readonly callback: ResizeObserverCallback) {}
          observe() {
            this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
          }
          unobserve() {}
          disconnect() {}
        };
        const { container } = render(<DataTable data={testData} columns={wideColumns} getRowId={(row) => row.id} />);
        return getGridTemplate(container);
      };

      try {
        expect(neededWidth).toBeGreaterThan(SPARKLINE_MIN_WIDTH);
        expect(templateAt(neededWidth - 1)).toContain(`${SIZE_COMPACT}px`);
        expect(templateAt(neededWidth)).toContain(`${SIZE_FULL}px`);
      } finally {
        globalThis.ResizeObserver = originalResizeObserver;
      }
    });

    describe('in a table that is too small for its normal columns', () => {
      const narrowColumns = [
        { ...metricColumns[0], meta: { minWidth: 200, minWidthNarrow: 150 } },
        { id: 'status', header: 'Status', cell: () => 'running', meta: { hiddenWhenNarrow: true } },
        ...['cpu', 'read', 'write'].map((id) => ({
          ...metricColumns[1], id, header: id, meta: { sizeCompact: SIZE_COMPACT, sizeFull: SIZE_FULL, sizeNarrow: 90 },
        })),
      ];
      const groups: MetricGroup[] = [{ label: 'CPU', columnIds: ['cpu'] }, { label: 'Disk', columnIds: ['read', 'write'] }];
      const widestGroup = 200 + 150 + 2 * SIZE_COMPACT;

      function renderAt(width: number) {
        sparklines = false;
        const originalResizeObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class {
          constructor(private readonly callback: ResizeObserverCallback) {}
          observe() {
            this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
          }
          unobserve() {}
          disconnect() {}
        };
        try {
          return render(<DataTable data={testData} columns={narrowColumns} getRowId={(row) => row.id} metricGroups={groups} />);
        } finally {
          globalThis.ResizeObserver = originalResizeObserver;
        }
      }

      it('uses the narrow sizes and leaves out the columns that say so, for every metric group', () => {
        const { container } = renderAt(widestGroup - 1);
        expect(getGridTemplate(container)).toBe('minmax(150px, 1fr) 90px');
        expect(screen.queryByText('Status')).toBeNull();
        expect(screen.queryByText('running')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Disk' }));
        expect(getGridTemplate(container)).toBe('minmax(150px, 1fr) 90px 90px');
      });

      it('keeps the normal sizes and all columns as soon as the widest group fits', () => {
        const { container } = renderAt(widestGroup);
        expect(getGridTemplate(container)).toBe(`minmax(200px, 1fr) 150px ${SIZE_COMPACT}px`);
        expect(screen.getByText('Status')).toBeTruthy();
      });
    });

    it('forces sizeCompact when showSparklines=false even at wide containerWidth', () => {
      sparklines = false;
      const originalResizeObserver = globalThis.ResizeObserver;
      let resizeCallback: ResizeObserverCallback | null = null;

      globalThis.ResizeObserver = class MockResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCallback = cb;
        }
        observe() {
          if (resizeCallback) {
            resizeCallback(
              [{ contentRect: { width: SPARKLINE_MIN_WIDTH + 500 } } as unknown as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          }
        }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;

      try {
        const { container } = render(
          <DataTable
            data={testData}
            columns={metricColumns}
            getRowId={(row) => row.id}
          />,
        );

        const style = getGridTemplate(container);
        expect(style).toContain(`${SIZE_COMPACT}px`);
        expect(style).not.toContain(`${SIZE_FULL}px`);
      } finally {
        globalThis.ResizeObserver = originalResizeObserver;
      }
    });
  });
});
