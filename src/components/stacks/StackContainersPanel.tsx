import { useCallback, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { CircleArrowUp, HardDrive, Play, RefreshCw, RotateCcw, RotateCw, ScrollText, Square, Terminal, X } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { StackContainer } from '@/types/stacks';
import type { ContainerMount, ContainerPort } from '@/types/docker-inventory';
import type { ImageUpdateSummary } from '@/types/image-updates';
import { checkImageUpdates, controlStack, getImageUpdateInfo } from '@/data/stacks/functions';
import { IMAGE_UPDATE_INFO_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { dedupeWildcardPorts, formatMountSource, formatPortMapping } from '@/components/docker/ContainerPortsMounts';
import ContainerLogViewer from '@/components/docker/ContainerLogViewer';
import ContainerTerminal from '@/components/docker/ContainerTerminal';
import ShellSelect from '@/components/docker/ShellSelect';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import ImageUpdateDialog from '@/components/stacks/ImageUpdateDialog';
import { newerVersionOutsideTag } from '@/lib/image-updates/version';
import { useDockerSettings } from '@/hooks/useDockerSettings';

interface StackContainersPanelProps {
  containers: StackContainer[];
  stackName: string;
  host: string;
  onRecreate: () => void;
  isDeploying: boolean;
}

type ControlAction = 'start' | 'stop' | 'restart';
type ControlTarget = { scope: 'stack' } | { scope: 'service'; service: string };

// Key format: 'stack:<action>' or 'svc:<service>-<action>'
// Namespaced to prevent collision if a service is named 'stack'.
type ActiveKey = string;

type ModalView = 'logs' | 'terminal';

export default function StackContainersPanel({ containers, stackName, host, onRecreate, isDeploying }: StackContainersPanelProps) {
  const [modalState, setModalState] = useState<{ container: StackContainer; view: ModalView } | null>(null);
  const [activeKey, setActiveKey] = useState<ActiveKey | null>(null);
  const [recreateConfirmOpen, setRecreateConfirmOpen] = useState(false);
  const [updateDialogContainer, setUpdateDialogContainer] = useState<StackContainer | null>(null);

  const { data: updateSummaries } = useQuery({
    queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY, host, stackName],
    queryFn: () => getImageUpdateInfo({ data: { stack: stackName, host } }),
    enabled: containers.length > 0,
    staleTime: 60_000,
    refetchOnMount: 'always',
  });

  const updateInfoByImage = useMemo(
    () => new Map((updateSummaries ?? []).map((summary) => [summary.image, summary])),
    [updateSummaries],
  );

  const controlMutation = useMutation({
    mutationFn: ({ action, target }: { action: ControlAction; target: ControlTarget }) => {
      const data = target.scope === 'stack'
        ? { stack: stackName, host, action, scope: 'stack' as const }
        : { stack: stackName, host, action, scope: 'service' as const, service: target.service };
      return controlStack({ data });
    },
    onSuccess: (_, { action, target }) => {
      const targetName = target.scope === 'stack' ? `${host}/${stackName}` : `${target.service} in ${host}/${stackName}`;
      toast.success(`${targetName} ${ACTION_PAST[action]} successfully`);
      setActiveKey(null);
    },
    onError: (err, { action, target }) => {
      const targetName = target.scope === 'stack' ? `${host}/${stackName}` : `${target.service} in ${host}/${stackName}`;
      console.error(`[StackContainersPanel] ${action} failed for ${targetName}:`, err);
      toast.error(`Failed to ${action} ${targetName}: ${err instanceof Error ? err.message : String(err)}`);
      setActiveKey(null);
    },
  });

  // Per-stack manual re-check: runs the same check-and-persist path as the
  // scheduled refresher for every image in the stack, then invalidates the
  // panel query so the badges and dialog carry the fresh verdict.
  const queryClient = useQueryClient();
  const checkMutation = useMutation({
    mutationFn: () => checkImageUpdates({ data: { stack: stackName, host } }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY, host, stackName] });
      const updates = result.summaries.filter((summary) => summary.updateAvailable === true).length;
      const skipped = result.summaries.filter((summary) => summary.notFromRegistry).length;
      if (skipped > 0 && result.checked === 0 && result.failed === 0) {
        toast.success('Nothing to check. This stack has no images from a registry.');
        return;
      }
      const checked = `Checked ${result.checked} image${result.checked === 1 ? '' : 's'}.`;
      const skippedNote = skipped > 0 ? ` Skipped ${skipped} that did not come from a registry.` : '';
      if (result.failed > 0) {
        toast.warning(`${checked} ${result.failed} could not be checked.${skippedNote}`);
      } else {
        const newer = result.summaries.filter((summary) => newerVersionOutsideTag(summary) !== null).length;
        toast.success(`${checked} ${updateNote(updates, newer, result.checked)}${skippedNote}`);
      }
    },
    onError: (err) => {
      console.error(`[StackContainersPanel] check updates failed for ${host}/${stackName}:`, err);
      toast.error(`Failed to check for updates on ${host}/${stackName}: ${err instanceof Error ? err.message : String(err)}`);
    },
  });

  function trigger(action: ControlAction, target: ControlTarget) {
    const key = target.scope === 'stack' ? `stack:${action}` : `svc:${target.service}-${action}`;
    setActiveKey(key);
    controlMutation.mutate({ action, target });
  }

  return (
    <div className="flex flex-col gap-4 py-4">
      <div className="flex flex-wrap items-center gap-2 max-md:*:grow">
        <span className="text-xs opacity-50 mr-1 max-md:hidden">Stack</span>
        <Button
          requires="write"
          size="sm"
          variant="outline"
          disabled={controlMutation.isPending || isDeploying || containers.length === 0}
          onClick={() => trigger('start', { scope: 'stack' })}
          aria-label="Start"
        >
          {activeKey === 'stack:start' ? <Spinner className="size-3" /> : <Play size={13} />}
          Start
        </Button>
        <Button
          requires="write"
          size="sm"
          variant="outline"
          disabled={controlMutation.isPending || isDeploying || containers.length === 0}
          onClick={() => trigger('stop', { scope: 'stack' })}
          aria-label="Stop"
        >
          {activeKey === 'stack:stop' ? <Spinner className="size-3" /> : <Square size={13} />}
          Stop
        </Button>
        <Button
          requires="write"
          size="sm"
          variant="outline"
          disabled={controlMutation.isPending || isDeploying || containers.length === 0}
          onClick={() => trigger('restart', { scope: 'stack' })}
          aria-label="Restart"
        >
          {activeKey === 'stack:restart' ? <Spinner className="size-3" /> : <RotateCcw size={13} />}
          Restart
        </Button>
        <Button
          requires="write"
          size="sm"
          variant="outline"
          disabled={controlMutation.isPending || isDeploying}
          onClick={() => setRecreateConfirmOpen(true)}
          aria-label="Recreate"
        >
          {isDeploying ? <Spinner className="size-3" /> : <RotateCw size={13} />}
          Recreate
        </Button>
        <Button
          requires="write"
          size="sm"
          variant="outline"
          disabled={checkMutation.isPending || containers.length === 0}
          onClick={() => checkMutation.mutate()}
          aria-label="Check for updates"
        >
          {checkMutation.isPending ? <Spinner className="size-3" /> : <RefreshCw size={13} />}
          Check for updates
        </Button>
      </div>

      {containers.length === 0 ? (
        <p className="text-sm opacity-50">
          No containers running for this stack.
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          {containers.map((container) => (
            <div
              key={container.id}
              className="flex md:items-center gap-2 py-1.5 px-2 rounded hover:bg-accent group"
            >
              <StatusDot status={container.status} />
              <div className="flex min-w-0 flex-1 items-center gap-x-2 max-md:flex-wrap">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="font-medium text-sm truncate">{container.name}</span>
                  {container.status !== 'running' && <span className="opacity-50 text-xs">{container.status}</span>}
                </div>
                <span className="opacity-30 text-xs truncate hidden grow shrink-0 basis-12 max-w-max md:block">{container.image}</span>
                <ContainerPortsMountsInline ports={container.ports} mounts={container.mounts} />

                <div className="ml-auto flex items-center gap-0.5 max-md:-ml-2 max-md:w-full">
                  <UpdateInfoButton
                    summary={updateInfoByImage.get(container.image)}
                    onOpen={() => setUpdateDialogContainer(container)}
                  />
                  {container.service && (
                    <ServiceControls
                      service={container.service}
                      isPending={controlMutation.isPending}
                      trigger={trigger}
                      onOpenLogs={() => setModalState({ container, view: 'logs' })}
                      onOpenTerminal={() => setModalState({ container, view: 'terminal' })}
                    />
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Dialog open={modalState !== null} busy={false} onOpenChange={(o) => { if (!o) setModalState(null); }}>
        <DialogContent className="w-[calc(100%-64px)] max-w-300 top-[calc(var(--app-height,100dvh)/2)] h-[min(70vh,var(--app-height,100dvh))] flex flex-col min-h-0 p-2 keyboard-open:pt-[max(0.5rem,env(safe-area-inset-top))]">
          <DialogTitle className="flex items-center justify-between px-1 py-2 text-sm font-medium">
            <span>{modalState?.container.name}</span>
            <Button variant="ghost" size="icon-sm" onClick={() => setModalState(null)} aria-label="Close">
              <X size={16} />
            </Button>
          </DialogTitle>
          <div className="flex flex-col min-h-0 flex-1">
            {modalState?.view === 'logs' && (
              <ContainerLogViewer containerId={modalState.container.id} host={host} wordWrap={false} />
            )}
            {modalState?.view === 'terminal' && (
              <TerminalDialogContent container={modalState.container} host={host} />
            )}
          </div>
        </DialogContent>
      </Dialog>

      {updateDialogContainer && (
        <ImageUpdateDialog
          open
          onClose={() => setUpdateDialogContainer(null)}
          stackName={stackName}
          host={host}
          container={updateDialogContainer}
          summary={updateInfoByImage.get(updateDialogContainer.image) ?? null}
        />
      )}

      <ConfirmDialog
        open={recreateConfirmOpen}
        onConfirm={() => {
          setRecreateConfirmOpen(false);
          onRecreate();
        }}
        onClose={() => setRecreateConfirmOpen(false)}
        title={`Recreate ${stackName}?`}
        description="Recreates all containers in this stack from the current images, even if their configuration is unchanged, and removes any containers with the same name even if they belong to other compose projects."
        confirmLabel="Recreate now"
        busy={false}
      />
    </div>
  );
}

function updateNote(updates: number, newer: number, checked: number): string {
  if (updates > 0) return `Update available for ${updates}.${newer > 0 ? ` A newer version exists for ${newer} more.` : ''}`;
  if (newer === 0) return 'No updates found.';
  return checked === 1
    ? 'No update for its tag, but a newer version exists.'
    : `No updates for their tags, but a newer version exists for ${newer}.`;
}

const ACTION_PAST: Record<ControlAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
};

function StatusDot({ status }: { status: string }) {
  const isRunning = status === 'running';
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={<span {...(isRunning && { role: 'img', 'aria-label': 'status: running' })} className="-mx-1 flex h-5 w-4 shrink-0 items-center justify-center" />}
        >
          <span className={`size-2 rounded-full ${isRunning ? 'bg-indicator-active' : 'bg-destructive'}`} />
        </TooltipTrigger>
        <TooltipContent>{status}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

const MAX_VISIBLE_PORT_CHIPS = 4;

function portKey(port: ContainerPort, idx: number): string {
  return `${port.containerPort}/${port.protocol}/${port.hostIp ?? ''}/${port.hostPort ?? ''}/${idx}`;
}

function ContainerPortsMountsInline({ ports, mounts }: { ports: ContainerPort[]; mounts: ContainerMount[] }) {
  if (ports.length === 0 && mounts.length === 0) return null;

  const dedupedPorts = dedupeWildcardPorts(ports);
  const visiblePorts = dedupedPorts.slice(0, MAX_VISIBLE_PORT_CHIPS);
  const overflowPorts = dedupedPorts.slice(MAX_VISIBLE_PORT_CHIPS);
  const mountLabel = `${mounts.length} mount${mounts.length === 1 ? '' : 's'}`;

  return (
    <TooltipProvider>
      <div className="flex items-center gap-1 flex-wrap md:shrink-9999">
        {visiblePorts.map((port, idx) => {
          const published = port.hostPort !== null;
          return (
            <span
              key={portKey(port, idx)}
              className={`font-mono text-[10px] px-1 py-0.5 rounded bg-chart-bg max-md:break-all md:whitespace-nowrap ${published ? 'text-foreground' : 'text-muted-foreground'}`}
            >
              {formatPortMapping(port)}
            </span>
          );
        })}
        {overflowPorts.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className="font-mono text-[10px] px-1 py-0.5 rounded bg-chart-bg text-muted-foreground shrink-0"
                  tabIndex={0}
                  aria-label={`${overflowPorts.length} more ports`}
                >
                  {`+${overflowPorts.length}`}
                </span>
              }
            />
            <TooltipContent side="top">
              <div className="flex flex-col gap-0.5">
                {overflowPorts.map((port, idx) => (
                  <span key={portKey(port, idx)}>{formatPortMapping(port)}</span>
                ))}
              </div>
            </TooltipContent>
          </Tooltip>
        )}
        {mounts.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  tabIndex={0}
                  aria-label={mountLabel}
                >
                  <HardDrive size={13} />
                </span>
              }
            />
            <TooltipContent side="top">
              <div className="flex flex-col gap-0.5">
                {mounts.map((mount, idx) => {
                  const { display } = formatMountSource(mount.source, mount.type);
                  return (
                    <span key={`${mount.source}/${mount.destination}/${idx}`}>
                      {display} -&gt; {mount.destination}{!mount.rw && ' [ro]'}
                    </span>
                  );
                })}
              </div>
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </TooltipProvider>
  );
}

function UpdateInfoButton({
  summary,
  onOpen,
}: {
  summary: ImageUpdateSummary | undefined;
  onOpen: () => void;
}) {
  const updateAvailable = summary?.updateAvailable === true;
  const newerVersion = newerVersionOutsideTag(summary);
  const label = summary?.error
    ? 'Update check failed'
    : updateAvailable
      ? summary.latestMatchingTag
        ? `Update available: ${summary.latestMatchingTag}`
        : 'Update available'
      : newerVersion !== null
        ? `Newer version: ${newerVersion}`
        : 'Image versions';
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onOpen}
              aria-label={label}
              className={updateAvailable ? 'text-success' : undefined}
            />
          }
        >
          <CircleArrowUp size={13} />
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function ServiceControls({
  service,
  isPending,
  trigger,
  onOpenLogs,
  onOpenTerminal,
}: {
  service: string;
  isPending: boolean;
  trigger: (action: ControlAction, target: ControlTarget) => void;
  onOpenLogs: () => void;
  onOpenTerminal: () => void;
}) {
  return (
    <TooltipProvider>
      <div className="flex items-center gap-0.5">
        <Button
          requires="write"
          tooltip={`Start ${service}`}
          variant="ghost"
          size="icon-sm"
          disabled={isPending}
          onClick={() => trigger('start', { scope: 'service', service })}
          aria-label={`Start ${service}`}
        >
          <Play size={13} />
        </Button>
        <Button
          requires="write"
          tooltip={`Stop ${service}`}
          variant="ghost"
          size="icon-sm"
          disabled={isPending}
          onClick={() => trigger('stop', { scope: 'service', service })}
          aria-label={`Stop ${service}`}
        >
          <Square size={13} />
        </Button>
        <Button
          requires="write"
          tooltip={`Restart ${service}`}
          variant="ghost"
          size="icon-sm"
          disabled={isPending}
          onClick={() => trigger('restart', { scope: 'service', service })}
          aria-label={`Restart ${service}`}
        >
          <RotateCcw size={13} />
        </Button>
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="ghost" size="icon-sm" onClick={onOpenLogs} aria-label="Logs" />}
          >
            <ScrollText size={13} />
          </TooltipTrigger>
          <TooltipContent>Logs</TooltipContent>
        </Tooltip>
        <Button requires="write" tooltip="Terminal" variant="ghost" size="icon-sm" onClick={onOpenTerminal} aria-label="Terminal">
          <Terminal size={13} />
        </Button>
      </div>
    </TooltipProvider>
  );
}

function TerminalDialogContent({ container, host }: { container: StackContainer; host: string }) {
  const { getContainerShell, setContainerShell } = useDockerSettings();
  const [resolvedShell, setResolvedShell] = useState<string | undefined>(undefined);
  const shellKey = `${host}/${container.name}`;
  const savedShell = getContainerShell(shellKey);
  const effectiveShell = (!savedShell || savedShell === 'auto') ? 'auto' : savedShell;
  const frozen = container.status !== 'running';

  const handleShellChange = (value: string) => {
    setContainerShell(shellKey, value);
    setResolvedShell(undefined);
  };

  const handleShellResolved = useCallback((s: string) => setResolvedShell(s), []);

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center px-1 py-1 border-b border-border">
        <ShellSelect
          value={effectiveShell}
          onChange={handleShellChange}
          resolvedShell={resolvedShell}
          className="ml-auto"
        />
      </div>
      <div className="flex-1 min-h-0">
        <ContainerTerminal
          containerId={container.id}
          host={host}
          shell={effectiveShell}
          frozen={frozen}
          wordWrap={false}
          onShellResolved={handleShellResolved}
        />
      </div>
    </div>
  );
}
