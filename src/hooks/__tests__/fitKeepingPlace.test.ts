import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { Terminal } from '@xterm/xterm';
import { fitKeepingPlace, MAX_NO_WRAP_COLS, widenForLongLines } from '@/hooks/useXtermSetup';

const SCROLLBACK = 50;
let terminal: Terminal;

beforeEach(() => {
  terminal = new Terminal({ convertEol: true, cols: 100, rows: 20, scrollback: SCROLLBACK, allowProposedApi: true });
});

afterEach(() => terminal.dispose());

function resizeTo(rows: number, wordWrap = false, cols = 30, hasShell = false): void {
  const dimensions = { cols, rows };
  fitKeepingPlace(terminal, { proposeDimensions: () => dimensions, fit: () => terminal.resize(dimensions.cols, dimensions.rows) }, wordWrap, hasShell);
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

  describe('the width while word wrap is off', () => {
    const writeText = (text: string) => new Promise<void>((resolve) => terminal.write(text, resolve));
    const SHELL_COLS = 500;

    it('stays the same for a shell with only short lines on the screen', async () => {
      terminal.resize(SHELL_COLS, 20);
      await writeText('$ ls\n$ ');
      resizeTo(17, false, 30, true);
      expect([terminal.cols, terminal.rows]).toEqual([SHELL_COLS, 17]);
    });

    it('stays the same for a program that fills every column', async () => {
      terminal.resize(SHELL_COLS, 20);
      await writeText('x'.repeat(SHELL_COLS));
      resizeTo(17, false, 30, true);
      expect(terminal.cols).toBe(SHELL_COLS);
    });

    it('stays the same for a full-screen program that wraps a long line itself', async () => {
      terminal.resize(SHELL_COLS, 20);
      await writeText('\x1b[?1049h' + 'x'.repeat(SHELL_COLS + 100));
      expect(terminal.buffer.active.getLine(1)?.isWrapped).toBe(true);
      resizeTo(17, false, 30, true);
      expect(terminal.cols).toBe(SHELL_COLS);
    });

    it('grows for a line that is longer than the terminal of a shell, and stays there when that line is gone', async () => {
      terminal.resize(SHELL_COLS, 20);
      await writeText('x'.repeat(SHELL_COLS + 100) + '\n');
      resizeTo(17, false, 30, true);
      const grown = terminal.cols;
      expect(grown).toBeGreaterThanOrEqual(SHELL_COLS + 100);

      await writeText('\x1b[H\x1b[2J\x1b[3J$ ');
      resizeTo(20, false, 30, true);
      expect(terminal.cols).toBe(grown);
    });

    it('follows the longest line of a log', async () => {
      await writeText('short\n');
      resizeTo(17);
      expect(terminal.cols).toBeLessThan(30);
    });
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

describe('widenForLongLines', () => {
  const COLS = 100;
  const writeText = (text: string) => new Promise<void>((resolve) => terminal.write(text, resolve));
  const fullLine = (row: number) => terminal.buffer.active.getLine(row)?.translateToString(true);
  const longLine = (length: number) => `start ${'x'.repeat(length - 10)} end`;

  beforeEach(() => {
    widenForLongLines(terminal);
  });

  it.each([[101], [150], [1000]])('shows a new line of %i characters in one row', async (length) => {
    await writeText(`${longLine(length)}\nnext\n`);
    expect([fullLine(0), fullLine(1)]).toEqual([longLine(length), 'next']);
  });

  it('shows a long line in one row when it arrives in pieces', async () => {
    const line = longLine(COLS * 3);
    await writeText(line.slice(0, 150));
    await writeText(line.slice(150));
    await writeText('\nnext\n');
    expect([fullLine(0), fullLine(1)]).toEqual([line, 'next']);
  });

  it('shows a long line in one row when the window changes before the line is complete', async () => {
    terminal.resize(500, 20);
    const line = longLine(1200);
    await writeText(line);
    resizeTo(17, false, 30, true);
    await writeText('\nnext\n');
    expect([fullLine(0), fullLine(1)]).toEqual([line, 'next']);
  });

  it('shows a long line of characters that take two columns in one row', async () => {
    const line = '\u754c'.repeat(COLS * 3);
    await writeText(`${line}\nnext\n`);
    expect([fullLine(0), fullLine(1)]).toEqual([line, 'next']);
  });

  it('shows a long line in one row while the view is scrolled up, and keeps the view', async () => {
    await write(200);
    terminal.scrollToLine(10);
    const top = topRow();
    await writeText(`${longLine(300)}\n`);
    expect(topRow()).toBe(top);
    const { baseY, cursorY } = terminal.buffer.active;
    expect(fullLine(baseY + cursorY - 1)).toBe(longLine(300));
  });

  it('changes the width once for many long lines in one write', async () => {
    let resizes = 0;
    terminal.onResize(() => resizes++);
    await writeText(Array.from({ length: 50 }, (_, i) => `${longLine(110 + i * 20)}\n`).join(''));
    expect(resizes).toBe(1);
  });

  it('wraps a line that is too long for the widest terminal, and keeps all of its text', async () => {
    const line = longLine(MAX_NO_WRAP_COLS + 100);
    await writeText(`${line}\nnext\n`);
    expect(terminal.cols).toBe(MAX_NO_WRAP_COLS);
    resizeTo(17);
    expect(terminal.cols).toBe(MAX_NO_WRAP_COLS);
    expect(`${fullLine(0)}${fullLine(1)}`).toBe(line);
  });

  it('keeps the width for lines that fit', async () => {
    await writeText(`${'x'.repeat(COLS)}\nshort\n`);
    expect(terminal.cols).toBe(COLS);
  });

  it('keeps the width for a full-screen program that wraps a long line itself', async () => {
    await writeText(`\x1b[?1049h${longLine(300)}\nnext\n`);
    expect(terminal.cols).toBe(COLS);
  });
});
