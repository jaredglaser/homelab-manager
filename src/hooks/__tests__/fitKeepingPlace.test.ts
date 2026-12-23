import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Terminal } from '@xterm/xterm';
import { fitKeepingPlace } from '@/hooks/useXtermSetup';

const SCROLLBACK = 50;
let terminal: Terminal;

beforeEach(() => {
  terminal = new Terminal({ convertEol: true, cols: 100, rows: 20, scrollback: SCROLLBACK, allowProposedApi: true });
});

afterEach(() => terminal.dispose());

function resizeTo(rows: number, wordWrap = false): void {
  const dimensions = { cols: 30, rows };
  fitKeepingPlace(terminal, { proposeDimensions: () => dimensions, fit: () => terminal.resize(dimensions.cols, dimensions.rows) }, wordWrap);
}

const write = (lines: number) =>
  new Promise<void>((resolve) => terminal.write(Array.from({ length: lines }, (_, i) => `line ${i} ${'x'.repeat(40)}\n`).join(''), resolve));

const rowText = (row: number) => terminal.buffer.active.getLine(row)?.translateToString(true).split(' x')[0];
const topRow = () => rowText(terminal.buffer.active.viewportY);

describe('fitKeepingPlace', () => {
  it.each([[40], [200]])('keeps the top line of a view that is scrolled up, with %i lines', async (lines) => {
    await write(lines);
    terminal.scrollToLine(10);
    const top = topRow();

    resizeTo(17);
    expect(topRow()).toBe(top);
    resizeTo(20);
    expect(topRow()).toBe(top);
  });

  it('keeps a view at the end of the log at the end', async () => {
    await write(200);

    for (const rows of [17, 20]) {
      resizeTo(rows);
      const { viewportY, baseY } = terminal.buffer.active;
      expect(viewportY).toBe(baseY);
    }
  });

  it('drops no line of a full scrollback while word wrap is off', async () => {
    await write(200);
    const kept = () => Array.from({ length: terminal.buffer.active.length }, (_, row) => rowText(row));
    const before = kept();

    resizeTo(17);

    expect(kept()).toEqual(before.slice(-(SCROLLBACK + 17)));
  });

  it('does not widen a full screen program at each resize', async () => {
    await new Promise<void>((resolve) => terminal.write(`\x1b[?1049h${'x'.repeat(100)}`, resolve));

    resizeTo(17);
    const { cols } = terminal;
    resizeTo(20);

    expect(terminal.cols).toBe(cols);
  });

  it('keeps the top line with word wrap on', async () => {
    terminal.resize(30, 20);
    await write(20);
    terminal.scrollToLine(4);
    const top = topRow();

    resizeTo(17, true);

    expect(topRow()).toBe(top);
  });
});
