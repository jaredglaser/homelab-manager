import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Terminal } from '@xterm/xterm';
import { fitKeepingPlace } from '@/hooks/useXtermSetup';

const SCROLLBACK = 50;
let terminal: Terminal;

beforeEach(() => {
  terminal = new Terminal({ convertEol: true, cols: 100, rows: 20, scrollback: SCROLLBACK, allowProposedApi: true });
});

afterEach(() => terminal.dispose());

function resizeTo(rows: number, wordWrap = false, cols = 30): void {
  const dimensions = { cols, rows };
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

  it('keeps the top line with word wrap on', async () => {
    terminal.resize(30, 20);
    await write(20);
    terminal.scrollToLine(4);
    const top = topRow();

    resizeTo(17, true);

    expect(topRow()).toBe(top);
  });

  describe('with a view that starts inside a wrapped line', () => {
    const TOP = 13;
    const logicalLine = () => {
      let row = terminal.buffer.active.viewportY;
      while (terminal.buffer.active.getLine(row)?.isWrapped) row--;
      return rowText(row);
    };

    beforeEach(async () => {
      terminal.resize(30, 20);
      await write(30);
      terminal.scrollToLine(TOP);
      expect(terminal.buffer.active.getLine(TOP)?.isWrapped).toBe(true);
    });

    it('keeps the row when only the height changes', () => {
      resizeTo(17, true);
      expect(terminal.buffer.active.viewportY).toBe(TOP);
    });

    it.each([[45], [60], [100]])('keeps the line when the width becomes %i', (cols) => {
      const line = logicalLine();
      resizeTo(20, true, cols);
      expect(logicalLine()).toBe(line);
    });

    it('keeps the row when a lower height drops the start of the line from a full scrollback', async () => {
      await new Promise<void>((resolve) => terminal.write(Array.from({ length: 200 }, (_, i) => `${String(i).padStart(29, '.')} `).join('') + '\n', resolve));
      terminal.scrollToLine(TOP);
      const row = topRow();

      for (const rows of [17, 20, 17]) {
        resizeTo(rows, true);
        expect(topRow()).toBe(row);
      }
    });

    it('keeps the text at the top when a wider terminal rewraps a line of many rows', async () => {
      await new Promise<void>((resolve) => terminal.write(Array.from({ length: 60 }, (_, i) => `${String(i).padStart(29, '.')} `).join('') + '\n', resolve));
      terminal.scrollToLine(TOP + 10);
      const row = topRow();

      resizeTo(20, true, 60);

      expect(topRow()).toContain(row as string);
    });

    it('keeps the row of a line that is still being written, which a wider terminal does not rewrap', async () => {
      await new Promise<void>((resolve) => terminal.write(Array.from({ length: 60 }, (_, i) => `${String(i).padStart(29, '.')} `).join(''), resolve));
      terminal.scrollToLine(TOP + 10);
      const row = topRow();

      resizeTo(20, true, 60);

      expect(topRow()).toBe(row);
    });

    it('stays where the resize left it when that line no longer fits in the scrollback', () => {
      resizeTo(20, true, 20);
      expect(terminal.buffer.active.viewportY).toBe(TOP);
    });
  });
});
