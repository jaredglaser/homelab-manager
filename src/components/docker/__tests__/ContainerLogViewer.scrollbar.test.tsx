import { beforeEach, expect, it, mock } from 'bun:test';
import type * as React from 'react';
import { act, render, screen } from '@testing-library/react';
import { mockModule } from '@/lib/test/mock-module';

let stateUpdates = 0;

mockModule<typeof React>('react', (real) => ({
  ...real,
  useState: <T,>(initial: T | (() => T)): [T, React.Dispatch<React.SetStateAction<T>>] => {
    const [value, setValue] = real.useState(initial);
    return [value, (next) => {
      stateUpdates++;
      setValue(next);
    }];
  },
}));

const buffer = { length: 0, viewportY: 0 };
const element = document.createElement('div');
Object.defineProperty(element, 'clientHeight', { value: 400 });

let lineArrived: () => void = () => {};
const disposable = { dispose: () => {} };
const terminal = {
  element,
  rows: 20,
  buffer: { active: buffer },
  onScroll: () => disposable,
  onRender: (listener: () => void) => {
    lineArrived = listener;
    return disposable;
  },
  onWriteParsed: () => disposable,
};

void mock.module('@/hooks/useXtermSetup', () => ({
  useXtermSetup: () => ({ containerRef: { current: null }, terminal, error: null, setWordWrap: () => {}, fitNow: () => {} }),
}));
void mock.module('@/hooks/useContainerLogs', () => ({
  useContainerLogs: () => ({ connected: true, message: null }),
}));

const { default: ContainerLogViewer } = await import('../ContainerLogViewer');

function receiveLine(length: number): void {
  act(() => {
    buffer.length = length;
    buffer.viewportY = Math.max(0, length - terminal.rows);
    lineArrived();
  });
}

const thumb = () => screen.getByTestId('log-vertical-scrollbar').firstElementChild as HTMLElement | null;

beforeEach(() => {
  buffer.length = 0;
  buffer.viewportY = 0;
  render(<ContainerLogViewer containerId="abc123" host="server" wordWrap />);
  stateUpdates = 0;
});

it('updates no state for a line that leaves the scrollbar hidden', () => {
  for (let i = 0; i < 5; i++) receiveLine(i);

  expect(stateUpdates).toBe(0);
  expect(thumb()).toBeNull();
});

it('updates no state for a line that leaves the scrollbar where it is', () => {
  receiveLine(100);
  expect(stateUpdates).toBe(1);
  expect(thumb()?.style.height).toBe('80px');
  expect(thumb()?.style.top).toBe('320px');

  for (let i = 0; i < 5; i++) receiveLine(100);
  expect(stateUpdates).toBe(1);

  receiveLine(200);
  expect(stateUpdates).toBe(2);
  expect(thumb()?.style.height).toBe('40px');

  receiveLine(10);
  expect(thumb()).toBeNull();
});
