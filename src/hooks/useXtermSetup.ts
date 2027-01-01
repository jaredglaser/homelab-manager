import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { FitAddon as FitAddonType } from '@xterm/addon-fit';
import type { IBufferLine, IDisposable, Terminal as TerminalType, ITerminalOptions } from '@xterm/xterm';
import { getCssVar } from '@/lib/charts/css-vars';
import { RESIZE_DEBOUNCE_MS } from '@/lib/constants/ui-timing';

// xterm has no native wordWrap option — wrapping is controlled by cols width.
// Used as the initial cols when the buffer is empty, and as the least a terminal with a shell gets.
// The server and the agent give a shell at most 500 columns.
const NO_WRAP_COLS = 500;
// Padding beyond the longest line so the cursor/last char isn't flush against the edge.
const NO_WRAP_PADDING = 10;
// xterm gives every line in the scrollback the full width. At 2000 columns, 2000 lines take about 50 MB,
// and one line of 200,000 characters would make the browser run out of memory. Longer lines wrap at this width.
export const MAX_NO_WRAP_COLS = 2000;
// Each widening rebuilds all lines. Widening by at least this factor keeps lines that get longer and longer from doing it every time.
const WIDEN_FACTOR = 1.25;

/** How many columns the text of a row takes. An emoji or a Chinese character takes two. */
function getTextCols(line: IBufferLine): number {
  const text = line.translateToString(true);
  if (/^[\x20-\xff]*$/.test(text)) return text.length;
  let cols = Math.min(line.length, text.length * 2);
  while (cols > 0) {
    const cell = line.getCell(cols - 1);
    if (cell?.getChars() || cell?.getWidth() === 0) break;
    cols--;
  }
  return cols;
}

function getLineStart({ buffer }: TerminalType, row: number): number {
  let start = row;
  while (start > 0 && buffer.active.getLine(start)?.isWrapped) start--;
  return start;
}

function getBufferMaxWidth(term: TerminalType): number {
  const buffer = term.buffer.active;
  const cursorRow = buffer.baseY + buffer.cursorY;
  const cursorLineStart = getLineStart(term, cursorRow);
  let max = 0;
  let currentLen = 0;
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    // xterm never joins the rows of the line with the cursor. If the width changes anyway,
    // that line gets gaps in its text once it is complete.
    if (cursorLineStart < cursorRow && i >= cursorLineStart && i <= cursorRow) continue;
    const segLen = getTextCols(line);
    // isWrapped=true means this segment continues the previous logical line.
    // Accumulate wrapped segments; reset on the start of each new logical line.
    currentLen = line.isWrapped ? currentLen + segLen : segLen;
    if (currentLen > max) max = currentLen;
  }
  return max;
}

/**
 * A program in a shell lays out its output for the width it is told. That width never shrinks to the text on the screen,
 * or `ls` and `vim` would use only a narrow part of the window.
 */
function getNoWrapCols(term: TerminalType, hasShell: boolean, maxCols: number): number {
  const contentWidth = getBufferMaxWidth(term);
  const contentCols = Math.min(contentWidth + NO_WRAP_PADDING, maxCols);
  if (hasShell) {
    const cols = Math.max(term.cols, NO_WRAP_COLS);
    // vim and less use the alternate buffer and wrap long lines themselves, which says nothing about the width they need.
    if (term.buffer.active.type === 'alternate') return cols;
    return contentWidth > cols ? Math.max(cols, contentCols) : cols;
  }
  return contentWidth > 0 ? contentCols : NO_WRAP_COLS;
}

type Fitter = Pick<FitAddonType, 'fit' | 'proposeDimensions'>;

function resizeKeepingPlace(term: TerminalType, resize: () => void): void {
  const { viewportY, baseY, cursorY } = term.buffer.active;
  const { cols } = term;
  const cursorRow = baseY + cursorY;
  const lineStart = getLineStart(term, viewportY);
  const holdsCursor = lineStart === getLineStart(term, cursorRow);
  const mark = (row: number) => (viewportY < baseY ? term.registerMarker(row - cursorRow) : undefined);
  const rowMarker = mark(viewportY);
  const lineMarker = mark(lineStart);
  resize();
  // xterm rewraps a line when the width changes, except the one with the cursor, and only its first row keeps its text.
  const rewrapped = term.cols !== cols && !holdsCursor;
  const marker = rewrapped ? lineMarker : rowMarker;
  if (marker && !marker.isDisposed) {
    // scrollToLine() moves from where the viewport was before the resize, so it misses unless a scroll syncs it first.
    term.scrollToBottom();
    term.scrollToLine(marker.line + (rewrapped ? Math.floor(((viewportY - lineStart) * cols) / term.cols) : 0));
  }
  rowMarker?.dispose();
  lineMarker?.dispose();
}

export function fitKeepingPlace(term: TerminalType, fitAddon: Fitter, wordWrap: boolean, hasShell: boolean, maxCols = MAX_NO_WRAP_COLS): void {
  resizeKeepingPlace(term, () => {
    if (wordWrap) {
      fitAddon.fit();
      return;
    }
    const rows = fitAddon.proposeDimensions()?.rows;
    if (rows) term.resize(getNoWrapCols(term, hasShell, maxCols), rows);
  });
}

/** Widens the terminal when a line arrives that is longer than it is wide, which makes xterm join the rows of that line. */
export function widenForLongLines(term: TerminalType, maxCols = MAX_NO_WRAP_COLS): IDisposable {
  let needed = 0;
  const lineFeed = term.onLineFeed(() => {
    const buffer = term.buffer.active;
    // vim and less use the alternate buffer and wrap long lines themselves.
    if (buffer.type === 'alternate') return;
    const lastRow = buffer.baseY + buffer.cursorY - 1;
    if (!buffer.getLine(lastRow)?.isWrapped) return;
    let width = 0;
    for (let row = getLineStart(term, lastRow); row <= lastRow; row++) {
      const line = buffer.getLine(row);
      if (line) width += getTextCols(line);
    }
    needed = Math.max(needed, width + NO_WRAP_PADDING);
  });
  // A resize inside onLineFeed would run in the middle of a write. Here the write is done and not yet painted.
  const writeParsed = term.onWriteParsed(() => {
    const cols = Math.min(Math.max(needed, Math.ceil(term.cols * WIDEN_FACTOR)), maxCols);
    const tooNarrow = needed > term.cols;
    needed = 0;
    if (tooNarrow && cols > term.cols) resizeKeepingPlace(term, () => term.resize(cols, term.rows));
  });
  return {
    dispose: () => {
      lineFeed.dispose();
      writeParsed.dispose();
    },
  };
}

/**
 * The shell is told at most `NO_WRAP_COLS` columns. A full-screen program such as less counts rows with that width,
 * so in a wider terminal it leaves old lines on the screen. This gives the terminal the shell's width while such a program runs.
 */
export function narrowForFullScreenPrograms(term: TerminalType): IDisposable {
  let scrollback: number | undefined;
  let programEnded = false;
  const restoreScrollback = () => {
    if (scrollback !== undefined) term.options.scrollback = scrollback;
    scrollback = undefined;
  };
  // This has to happen before the program draws, which it often does in the same write.
  const bufferChange = term.buffer.onBufferChange((buffer) => {
    programEnded = buffer.type !== 'alternate';
    if (programEnded || term.cols <= NO_WRAP_COLS || scrollback !== undefined) return;
    scrollback = term.options.scrollback ?? 0;
    // Long lines take more rows now. Without room for them, the oldest lines would be lost.
    term.options.scrollback = scrollback * Math.ceil(term.cols / NO_WRAP_COLS);
    term.resize(NO_WRAP_COLS, term.rows);
  });
  // The program's end restores the cursor after the buffer has changed, so the terminal is widened only after the write.
  const writeParsed = term.onWriteParsed(() => {
    if (!programEnded) return;
    programEnded = false;
    resizeKeepingPlace(term, () => term.resize(getNoWrapCols(term, true, MAX_NO_WRAP_COLS), term.rows));
    restoreScrollback();
  });
  return {
    dispose: () => {
      bufferChange.dispose();
      writeParsed.dispose();
      restoreScrollback();
    },
  };
}

interface UseXtermSetupResult {
  containerRef: RefObject<HTMLDivElement | null>;
  terminal: TerminalType | null;
  /** Set when the dynamic `@xterm/xterm` import or terminal construction fails (CSP, chunk hash mismatch after deploy, network blip). Lets the parent show an error instead of spinning on the skeleton forever. */
  error: Error | null;
  /**
   * Toggle word wrap. When disabled, cols is sized to the widest line in the
   * buffer (expanding as new lines arrive, up to `maxCols`), and with a
   * shell it is never less than `NO_WRAP_COLS`. The parent container
   * must set `overflow-x: auto; overflow-y: hidden` to provide horizontal
   * scroll (xterm has no native horizontal scroll widget). When enabled,
   * FitAddon refits to the container width. Safe to call before the terminal
   * is ready — applies on the next render once terminal state is available.
   */
  setWordWrap: (enabled: boolean) => void;
  /** Fits to the container at once and never throws. A resize that the caller does not announce is fitted after a delay. */
  fitNow: () => void;
}

/** @param maxCols The width at which lines wrap while word wrap is off. */
export function useXtermSetup(options: ITerminalOptions, maxCols = MAX_NO_WRAP_COLS): UseXtermSetupResult {
  const containerRef = useRef<HTMLDivElement>(null);
  const [terminal, setTerminal] = useState<TerminalType | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const terminalRef = useRef<TerminalType | null>(null);
  const fitAddonRef = useRef<Fitter | null>(null);
  const wordWrapEnabledRef = useRef(true);
  const hasShellRef = useRef(!options.disableStdin);
  const fitErrorLoggedRef = useRef(false);
  const noWrapListenersRef = useRef<IDisposable[]>([]);

  const fitNow = useCallback(() => {
    const term = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon) return;
    try {
      fitKeepingPlace(term, fitAddon, wordWrapEnabledRef.current, hasShellRef.current, maxCols);
    } catch (err) {
      if (!fitErrorLoggedRef.current) console.error('[useXtermSetup] fit() failed:', err);
      fitErrorLoggedRef.current = true;
    }
  }, [maxCols]);

  useEffect(() => {
    let disposed = false;

    void (async () => {
      try {
        const [xtermMod, fitMod] = await Promise.all([
          import('@xterm/xterm'),
          import('@xterm/addon-fit'),
        ]);
        await import('@xterm/xterm/css/xterm.css');
        if (disposed) return;

        // Handle CJS default export (bun) vs ESM named export (Vite)
        const xtermAny = xtermMod as Record<string, unknown>;
        const Terminal = (xtermAny.Terminal ??
          (xtermAny.default as Record<string, unknown>).Terminal) as typeof TerminalType;
        const fitAny = fitMod as Record<string, unknown>;
        const FitAddon = (fitAny.FitAddon ??
          (fitAny.default as Record<string, unknown>).FitAddon) as new () => FitAddonType;

        const bg = getCssVar('--chart-bg');
        const fg = getCssVar('--chart-text-muted');

        const term = new Terminal({
          fontSize: 12,
          fontFamily: 'monospace',
          scrollback: 2000,
          ...options,
          theme: {
            ...(bg && { background: bg }),
            ...(fg && { foreground: fg }),
          },
        });

        const fitAddon = new FitAddon();
        fitAddonRef.current = fitAddon;
        term.loadAddon(fitAddon);

        if (containerRef.current) term.open(containerRef.current);

        terminalRef.current = term;
        // Before anyone gets the terminal, because a shell starts with the size it has then.
        if (containerRef.current) fitNow();
        setTerminal(term);
      } catch (err) {
        console.error('Failed to initialize terminal:', err);
        if (!disposed) {
          setError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();

    return () => {
      disposed = true;
      fitAddonRef.current = null;
      noWrapListenersRef.current.forEach((listener) => listener.dispose());
      noWrapListenersRef.current = [];
      terminalRef.current?.dispose();
      terminalRef.current = null;
    };
  // options captured once at mount; changing options mid-session would require recreating the xterm instance
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync terminal theme when the color scheme changes (xterm uses a canvas renderer,
  // so CSS variable changes don't apply automatically)
  useEffect(() => {
    if (!terminal) return;
    const root = document.documentElement;
    const applyTheme = () => {
      const bg = getCssVar('--chart-bg');
      const fg = getCssVar('--chart-text-muted');
      terminal.options.theme = {
        ...(bg && { background: bg }),
        ...(fg && { foreground: fg }),
      };
    };
    const observer = new MutationObserver(applyTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['data-color-scheme'] });
    return () => observer.disconnect();
  }, [terminal]);

  // Re-fit on container resize (debounced to avoid rapid reflows during Collapse animation).
  // containerRef.current is populated in real use (component renders <div ref={containerRef}>);
  // in test environments it may be null, so we guard against it.
  useEffect(() => {
    if (!fitAddonRef.current) return;
    if (!containerRef.current) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(fitNow, RESIZE_DEBOUNCE_MS);
    });
    observer.observe(containerRef.current);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      observer.disconnect();
    };
  }, [terminal, fitNow]);

  const setWordWrap = useCallback((enabled: boolean) => {
    wordWrapEnabledRef.current = enabled;
    const term = terminalRef.current;
    if (!term) return;
    noWrapListenersRef.current.forEach((listener) => listener.dispose());
    noWrapListenersRef.current = [];
    if (enabled) {
      try { fitAddonRef.current?.fit(); } catch { /* ignore if not yet visible */ }
    } else {
      term.resize(getNoWrapCols(term, hasShellRef.current, maxCols), term.rows);
      noWrapListenersRef.current = [widenForLongLines(term, maxCols)];
      if (hasShellRef.current) noWrapListenersRef.current.push(narrowForFullScreenPrograms(term));
    }
  }, [maxCols]);

  return { containerRef, terminal, error, setWordWrap, fitNow };
}
