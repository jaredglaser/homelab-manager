import { memo, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { TerminalScrollbar } from '@/components/docker/TerminalScrollbar';
import { TerminalTouchScroll } from '@/components/docker/TerminalTouchScroll';
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute';
import { useXtermSetup } from '@/hooks/useXtermSetup';
import { useContainerTerminal } from '@/hooks/useContainerTerminal';
import { useContainerTerminal as useDemoContainerTerminal } from '@/hooks/useDemoContainerTerminal';
import { IS_DEMO_MODE } from '@/lib/constants/demo';

const useTerminalSession = IS_DEMO_MODE ? useDemoContainerTerminal : useContainerTerminal;

interface ContainerTerminalProps {
  containerId: string;
  host: string;
  shell: string;
  frozen: boolean;
  wordWrap: boolean;
  /** Called when the agent reports which shell it actually spawned (for `auto`). */
  onShellResolved?: (shell: string) => void;
  /** Drop incoming output frames while the modal exit animation runs. */
  paused?: boolean;
}

export default memo(function ContainerTerminal({
  containerId,
  host,
  shell,
  frozen,
  wordWrap,
  onShellResolved,
  paused = false,
}: ContainerTerminalProps) {
  useKeyboardAttribute();
  const { containerRef, terminal, error: setupError, setWordWrap } = useXtermSetup({
    disableStdin: false,
    cursorBlink: true,
    convertEol: true,
  });
  const [ready, setReady] = useState(false);

  // terminal is a dep so this re-runs once the xterm instance is ready
  useEffect(() => {
    setWordWrap(wordWrap);
  }, [terminal, wordWrap, setWordWrap]);

  const { isConnected, error: wsError, canReconnect, resolvedShell, sessionEnded, reconnect } = useTerminalSession({
    containerId,
    host,
    shell,
    terminal,
    enabled: !frozen,
    paused,
  });

  // Surface either failure path: xterm bootstrap (dynamic import) or WS lifecycle.
  const error = setupError ?? wsError;

  useEffect(() => {
    if (resolvedShell && onShellResolved) onShellResolved(resolvedShell);
  }, [resolvedShell, onShellResolved]);

  useEffect(() => {
    if (isConnected && terminal) setReady(true);
  }, [isConnected, terminal]);

  // Block input while the container is stopped
  useEffect(() => {
    if (!terminal) return;
    terminal.options.disableStdin = frozen;
  }, [terminal, frozen]);

  const showSkeleton = !ready && !error && !frozen;

  return (
    <div className="relative rounded-sm bg-chart-bg! h-full min-h-0 flex flex-col overflow-hidden">
      <div className="relative flex-1 min-h-0">
        <TerminalTouchScroll terminal={terminal}>
          <div
            ref={containerRef}
            className={`absolute inset-0 box-content p-2 transition-opacity duration-300 ${!wordWrap ? 'xterm-own-scrollbar-hidden xterm-row-end-room overflow-x-auto overflow-y-hidden' : ''} ${showSkeleton ? 'opacity-0' : 'opacity-100'}`}
          />
        </TerminalTouchScroll>
        {!wordWrap && !showSkeleton && <TerminalScrollbar terminal={terminal} />}
      </div>
      {showSkeleton && (
        <div className="absolute inset-0 px-3 pb-3 flex flex-col gap-1 pt-2">
          {Array.from({ length: 14 }, (_, i) => (
            <Skeleton
              key={i}
              className="h-4 rounded bg-accent!"
              style={{ width: `${45 + ((i * 37) % 50)}%` }}
            />
          ))}
        </div>
      )}
      {frozen && (
        <div className="absolute inset-0 flex items-center justify-center bg-scrim/40 rounded-sm">
          <p className="text-sm text-(--text-disabled)">Container stopped</p>
        </div>
      )}
      {error && !frozen && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-scrim/60 rounded-sm px-4 text-center">
          <p className="text-sm text-destructive">{error.message}</p>
          {wsError && canReconnect && (
            <Button size="sm" variant="outline" onClick={reconnect}>
              Reconnect
            </Button>
          )}
        </div>
      )}
      {sessionEnded && !frozen && !error && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-scrim/40 rounded-sm gap-3">
          <p className="text-sm text-(--text-disabled)">Terminal closed</p>
          <Button size="sm" variant="outline" onClick={reconnect}>
            Reconnect
          </Button>
        </div>
      )}
    </div>
  );
});
