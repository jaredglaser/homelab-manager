import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { FitAddon as FitAddonType } from '@xterm/addon-fit';
import type { Terminal as TerminalType, ITerminalOptions } from '@xterm/xterm';
import { getCssVar } from '@/lib/charts/css-vars';
import { RESIZE_DEBOUNCE_MS } from '@/lib/constants/ui-timing';

// xterm has no native wordWrap option — wrapping is controlled by cols width.
// Used as the initial cols when the buffer is empty, and as the least a terminal with a shell gets.
// The server and the agent give a shell at most 500 columns.
const NO_WRAP_COLS = 500;
// Padding beyond the longest line so the cursor/last char isn't flush against the edge.
const NO_WRAP_PADDING = 10;

function getBufferMaxWidth(term: TerminalType): number {
  const buffer = term.buffer.active;
  let max = 0;
  let currentLen = 0;
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const segLen = line.translateToString(true).length;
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
function getNoWrapCols(term: TerminalType, hasShell: boolean): number {
  const contentWidth = getBufferMaxWidth(term);
  if (hasShell) {
    const cols = Math.max(term.cols, NO_WRAP_COLS);
    // vim and less use the alternate buffer and wrap long lines themselves, which says nothing about the width they need.
    if (term.buffer.active.type === 'alternate') return cols;
    return contentWidth > cols ? contentWidth + NO_WRAP_PADDING : cols;
  }
  return contentWidth > 0 ? contentWidth + NO_WRAP_PADDING : NO_WRAP_COLS;
}

type Fitter = Pick<FitAddonType, 'fit' | 'proposeDimensions'>;

function getLineStart({ buffer }: TerminalType, row: number): number {
  let start = row;
  while (start > 0 && buffer.active.getLine(start)?.isWrapped) start--;
  return start;
}

export function fitKeepingPlace(term: TerminalType, fitAddon: Fitter, wordWrap: boolean, hasShell: boolean): void {
  const { viewportY, baseY, cursorY } = term.buffer.active;
  const { cols } = term;
  const cursorRow = baseY + cursorY;
  const lineStart = getLineStart(term, viewportY);
  const holdsCursor = lineStart === getLineStart(term, cursorRow);
  const mark = (row: number) => (viewportY < baseY ? term.registerMarker(row - cursorRow) : undefined);
  const rowMarker = mark(viewportY);
  const lineMarker = mark(lineStart);
  if (wordWrap) {
    fitAddon.fit();
  } else {
    const rows = fitAddon.proposeDimensions()?.rows;
    if (rows) term.resize(getNoWrapCols(term, hasShell), rows);
  }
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

interface UseXtermSetupResult {
  containerRef: RefObject<HTMLDivElement | null>;
  terminal: TerminalType | null;
  /** Set when the dynamic `@xterm/xterm` import or terminal construction fails (CSP, chunk hash mismatch after deploy, network blip). Lets the parent show an error instead of spinning on the skeleton forever. */
  error: Error | null;
  /**
   * Toggle word wrap. When disabled, cols is sized to the widest line in the
   * buffer (expanding dynamically as new lines arrive), and with a shell it is
   * never less than `NO_WRAP_COLS`. The parent container
   * must set `overflow-x: auto; overflow-y: hidden` to provide horizontal
   * scroll (xterm has no native horizontal scroll widget). When enabled,
   * FitAddon refits to the container width. Safe to call before the terminal
   * is ready — applies on the next render once terminal state is available.
   */
  setWordWrap: (enabled: boolean) => void;
  /** Fits to the container at once and never throws. A resize that the caller does not announce is fitted after a delay. */
  fitNow: () => void;
}

export function useXtermSetup(options: ITerminalOptions): UseXtermSetupResult {
  const containerRef = useRef<HTMLDivElement>(null);
  const [terminal, setTerminal] = useState<TerminalType | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const terminalRef = useRef<TerminalType | null>(null);
  const fitAddonRef = useRef<Fitter | null>(null);
  const wordWrapEnabledRef = useRef(true);
  const hasShellRef = useRef(!options.disableStdin);
  const fitErrorLoggedRef = useRef(false);
  // Disposable for the onLineFeed listener used to expand cols in no-wrap mode.
  const lineFeedDisposableRef = useRef<{ dispose(): void } | null>(null);

  const fitNow = useCallback(() => {
    const term = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon) return;
    try {
      fitKeepingPlace(term, fitAddon, wordWrapEnabledRef.current, hasShellRef.current);
    } catch (err) {
      if (!fitErrorLoggedRef.current) console.error('[useXtermSetup] fit() failed:', err);
      fitErrorLoggedRef.current = true;
    }
  }, []);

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
      lineFeedDisposableRef.current?.dispose();
      lineFeedDisposableRef.current = null;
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
    if (enabled) {
      lineFeedDisposableRef.current?.dispose();
      lineFeedDisposableRef.current = null;
      try { fitAddonRef.current?.fit(); } catch { /* ignore if not yet visible */ }
    } else {
      term.resize(getNoWrapCols(term, hasShellRef.current), term.rows);
      // Expand cols as new lines arrive so long lines don't wrap in no-wrap mode.
      lineFeedDisposableRef.current?.dispose();
      lineFeedDisposableRef.current = term.onLineFeed(() => {
        const t = terminalRef.current;
        if (!t || wordWrapEnabledRef.current) return;
        const buffer = t.buffer.active;
        const cursorAbsY = buffer.viewportY + buffer.cursorY;
        const cursorLine = buffer.getLine(cursorAbsY);
        if (cursorLine?.isWrapped) {
          // Soft wrap: a line overflowed current cols. Scan the full buffer to
          // find the true maximum logical line width (accounting for all isWrapped
          // segments) and resize once rather than growing incrementally.
          const maxWidth = getBufferMaxWidth(t);
          const needed = maxWidth + NO_WRAP_PADDING;
          if (needed > t.cols) t.resize(needed, t.rows);
        } else {
          // Hard line feed (\n): check if the just-completed line needs more room.
          const prevLine = buffer.getLine(Math.max(0, cursorAbsY - 1));
          if (!prevLine) return;
          const width = prevLine.translateToString(true).length + NO_WRAP_PADDING;
          if (width > t.cols) t.resize(width, t.rows);
        }
      });
    }
  }, []);

  return { containerRef, terminal, error, setWordWrap, fitNow };
}
