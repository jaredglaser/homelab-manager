import { memo, useCallback, useEffect, useState } from 'react';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import IconTooltip from '@/components/docker/IconTooltip';
import ShellSelect from '@/components/docker/ShellSelect';
import { ScrollText, Terminal, History, X, WrapText } from 'lucide-react';
import { getIconUrl, FALLBACK_ICON_URL } from '@/lib/utils/icon-resolver';
import { cn } from '@/lib/utils/cn';
import ContainerLogViewer from '@/components/docker/ContainerLogViewer';
import ContainerTerminal from '@/components/docker/ContainerTerminal';
import ContainerHistoryPage from '@/components/docker/ContainerHistoryPage';
import ContainerStateChip from '@/components/docker/ContainerStateChip';
import ContainerActionButtons from '@/components/docker/ContainerActionButtons';
import { useDockerSettings } from '@/hooks/useDockerSettings';
import { useRoleAccess } from '@/hooks/useAuth';
import { shortContainerId } from '@/lib/utils/docker-hierarchy-builder';
import type { DockerInventorySnapshotContainer } from '@/types/docker-inventory';

export type ModalTab = 'logs' | 'terminal' | 'history';
export type ContainerAction = 'start' | 'stop' | 'restart';

interface ContainerModalProps {
  open: boolean;
  onClose: () => void;
  containerId: string;
  host: string;
  inventory: DockerInventorySnapshotContainer;
  initialTab?: ModalTab;
  iconSlug?: string | null;
}

const TABS: { key: ModalTab; label: string; Icon: typeof ScrollText }[] = [
  { key: 'logs', label: 'Logs', Icon: ScrollText },
  { key: 'terminal', label: 'Terminal', Icon: Terminal },
  { key: 'history', label: 'History', Icon: History },
];

function TabSwitch({
  value,
  onChange,
  isRunning,
}: {
  value: ModalTab;
  onChange: (tab: ModalTab) => void;
  isRunning: boolean;
}) {
  return (
    <div className="inline-flex gap-0.5 rounded-full p-0.5 bg-background">
      {TABS.map(({ key, label, Icon }) => {
        const active = value === key;
        const disabled = key === 'terminal' && !isRunning;
        if (key === 'terminal') {
          return (
            <Button
              key={key}
              requires="write"
              variant="ghost"
              disabled={disabled}
              onClick={() => onChange(key)}
              className={cn(
                'h-auto gap-1.5 px-3 @max-md:px-2 @max-[22rem]:px-1.5 py-1 rounded-full text-xs font-medium normal-case tracking-normal transition-all hover:bg-transparent',
                active ? 'bg-popover shadow-(--shadow-1) text-foreground' : 'text-muted-foreground',
              )}
            >
              <Icon size={12} className="@max-md:hidden" />
              {label}
            </Button>
          );
        }
        return (
          <button
            key={key}
            type="button"
            disabled={disabled}
            onClick={() => onChange(key)}
            className={cn(
              'inline-flex items-center gap-1.5 px-3 @max-md:px-2 @max-[22rem]:px-1.5 py-1 rounded-full text-xs font-medium transition-all',
              active && 'bg-popover shadow-(--shadow-1)',
              disabled
                ? 'text-(--text-disabled) cursor-not-allowed'
                : active
                  ? 'text-foreground cursor-pointer'
                  : 'text-muted-foreground cursor-pointer',
            )}
          >
            <Icon size={12} className="@max-md:hidden" />
            {label}
          </button>
        );
      })}
    </div>
  );
}

function ModalHeader({
  inventory,
  containerId,
  host,
  iconUrl,
  iconError,
  onIconError,
  activeTab,
  onTabChange,
  resolvedShell,
  shell,
  onShellChange,
  wordWrap,
  onWrapToggle,
  onClose,
}: {
  inventory: DockerInventorySnapshotContainer;
  containerId: string;
  host: string;
  iconUrl: string;
  iconError: boolean;
  onIconError: () => void;
  activeTab: ModalTab;
  onTabChange: (tab: ModalTab) => void;
  resolvedShell: string | undefined;
  shell: string;
  onShellChange: (shell: string) => void;
  wordWrap: boolean;
  onWrapToggle: () => void;
  onClose: () => void;
}) {
  const isRunning = inventory.state === 'running';
  const shortId = shortContainerId(inventory.containerId);

  return (
    <div className="@container shrink-0 border-b border-border bg-popover">
      <div className="flex flex-wrap items-center gap-x-2 @max-[22rem]:gap-x-1 gap-y-1.5 px-2 py-1.5 @3xl:grid @3xl:min-h-[51px] @3xl:grid-cols-[1fr_auto_1fr] @3xl:px-3 @3xl:py-2">
        <div className="flex flex-[1_1_calc(100%-10rem)] items-center gap-2 min-w-0 @3xl:gap-3">
          <img
            src={iconError ? FALLBACK_ICON_URL : iconUrl}
            alt=""
            className="w-6 h-6 shrink-0 rounded-sm @max-[22rem]:hidden"
            onError={onIconError}
          />
          <div className="flex flex-col gap-0 min-w-0">
            <span className="text-sm font-semibold leading-tight truncate @3xl:max-w-[160px]">
              {inventory.name}
            </span>
            <span className="font-mono text-[10px] leading-tight whitespace-nowrap text-ellipsis overflow-x-clip text-(--text-disabled)">
              {inventory.host} / {shortId}
            </span>
          </div>
          <ContainerStateChip state={inventory.state} />
        </div>

        <div className="order-2 flex min-h-8 items-center @3xl:order-none">
          <TabSwitch value={activeTab} onChange={onTabChange} isRunning={isRunning} />
        </div>

        <div className="contents @3xl:flex @3xl:items-center @3xl:justify-end @3xl:gap-2">
          <div className="order-3 ml-auto flex items-center gap-2 @max-md:gap-1 @3xl:order-none">
            {activeTab === 'terminal' && (
              <ShellSelect
                value={shell}
                onChange={onShellChange}
                resolvedShell={resolvedShell}
                className="shrink-0 @max-md:px-2 @max-[22rem]:px-1.5"
              />
            )}

            {(activeTab === 'logs' || activeTab === 'terminal') && (
              <IconTooltip label={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onWrapToggle}
                  className={`p-1! shrink-0 ${wordWrap ? 'text-primary!' : 'text-(--text-disabled)!'}`}
                  aria-label="Toggle word wrap"
                >
                  <WrapText size={16} />
                </Button>
              </IconTooltip>
            )}
          </div>

          <div className="order-1 flex items-center gap-2 @max-md:gap-1 @3xl:order-none">
            <ContainerActionButtons containerId={containerId} containerName={inventory.name} host={host} isRunning={isRunning} />

            <div className="w-px h-5 shrink-0 bg-border" />

            <IconTooltip label="Close">
              <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close modal" className="p-1! shrink-0">
                <X size={16} />
              </Button>
            </IconTooltip>
          </div>
        </div>
      </div>
    </div>
  );
}

export default memo(function ContainerModal({
  open,
  onClose,
  containerId,
  host,
  inventory,
  initialTab = 'logs',
  iconSlug,
}: ContainerModalProps) {
  const [activeTab, setActiveTab] = useState<ModalTab>(initialTab);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [resolvedShell, setResolvedShell] = useState<string | undefined>(undefined);
  const [iconError, setIconError] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);
  const [closing, setClosing] = useState(false);

  const { getContainerShell, setContainerShell } = useDockerSettings();
  const shellKey = `${host}/${inventory.name}`;
  const savedShell = getContainerShell(shellKey);
  const effectiveShell =
    savedShell === undefined || savedShell === '' || savedShell === 'auto' ? 'auto' : savedShell;

  const isRunning = inventory.state === 'running';
  const canOpenTerminal = useRoleAccess('write').kind === 'allowed';

  // initialTab prop changes are ignored by useState after first mount because ContainerModal
  // stays mounted in ContainerDetailPanel (not conditionally rendered). Sync on each open.
  useEffect(() => {
    if (open) {
      const tab = initialTab === 'terminal' && !canOpenTerminal ? 'logs' : initialTab;
      setActiveTab(tab);
      if (tab === 'terminal') setTerminalMounted(true);
      setClosing(false);
    }
  }, [open, initialTab, canOpenTerminal]);

  // setClosing must land in the same commit as the exit transition starting,
  // or the heavy content keeps rendering inside the 150ms ending-style window.
  const requestClose = useCallback(() => {
    setClosing(true);
    onClose();
  }, [onClose]);

  const handleTabChange = useCallback(
    (tab: ModalTab) => {
      if (tab === 'terminal' && !canOpenTerminal) return;
      setActiveTab(tab);
      if (tab === 'terminal' && !terminalMounted) {
        setTerminalMounted(true);
      }
    },
    [terminalMounted, canOpenTerminal],
  );

  const handleShellChange = useCallback(
    (shell: string) => {
      setContainerShell(shellKey, shell);
      setResolvedShell(undefined);
    },
    [shellKey, setContainerShell],
  );

  const handleShellResolved = useCallback((s: string) => setResolvedShell(s), []);

  const iconUrl = getIconUrl(iconSlug ?? null, inventory.image);

  useEffect(() => {
    setIconError(false);
  }, [iconUrl]);

  return (
    <Dialog open={open} busy={false} onOpenChange={(isOpen) => { if (!isOpen) requestClose(); }}>
      <DialogContent className="flex flex-col min-h-0 overflow-hidden rounded-lg bg-popover w-[calc(100%-64px)] max-w-[1200px] h-[calc(var(--app-height,100dvh)-80px)] p-0 mobile:h-[var(--app-height,100dvh)] mobile:max-h-none mobile:w-full mobile:max-w-none mobile:rounded-none mobile:pt-[env(safe-area-inset-top)] mobile:pr-[env(safe-area-inset-right)] mobile:pb-[env(safe-area-inset-bottom)] mobile:pl-[env(safe-area-inset-left)] keyboard-open:top-[calc(var(--app-height)/2)] keyboard-open:max-h-none keyboard-open:pb-0">
      <ModalHeader
        inventory={inventory}
        containerId={containerId}
        host={host}
        iconUrl={iconUrl}
        iconError={iconError}
        onIconError={() => setIconError(true)}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        resolvedShell={resolvedShell}
        shell={effectiveShell}
        onShellChange={handleShellChange}
        wordWrap={wordWrap}
        onWrapToggle={() => setWordWrap((w) => !w)}
        onClose={requestClose}
      />

      <div className={`flex-1 flex flex-col ${activeTab === 'history' ? 'min-h-[480px]' : 'min-h-0'}`}>
        <div className={activeTab === 'logs' ? 'flex-1 min-h-0' : 'hidden'}>
          <ContainerLogViewer containerId={containerId} host={host} wordWrap={wordWrap} paused={closing} />
        </div>

        {/* stay mounted after first open: unmounting xterm clears the scrollback buffer */}
        {terminalMounted && (
          <div className={activeTab === 'terminal' ? 'flex-1 min-h-0' : 'hidden'}>
            <ContainerTerminal
              containerId={containerId}
              host={host}
              shell={effectiveShell}
              frozen={!isRunning}
              wordWrap={wordWrap}
              onShellResolved={handleShellResolved}
              paused={closing}
            />
          </div>
        )}
        {!terminalMounted && activeTab === 'terminal' && (
          <div className="flex-1 min-h-0 bg-chart-bg" />
        )}

        {activeTab === 'history' && !closing && (
          <div className="flex-1 min-h-0">
            <ContainerHistoryPage
              key={`${host}/${containerId}`}
              containerId={containerId}
              host={host}
              initialMetrics="cpu,memory"
            />
          </div>
        )}
      </div>
      </DialogContent>
    </Dialog>
  );
});
