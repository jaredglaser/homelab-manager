import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Play, Square, RotateCcw } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/hooks/toastAtom';
import { controlContainer } from '@/data/docker/functions';

interface ContainerActionButtonsProps {
  containerId: string;
  host: string;
  isRunning: boolean;
  isAgent: boolean;
}

type ContainerAction = 'start' | 'stop' | 'restart';

const ACTION_PAST: Record<ContainerAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
};

const AGENT_STOP_REASON = 'Stopping the agent would disconnect this host. Stop it on the host itself.';

export default function ContainerActionButtons({
  containerId,
  host,
  isRunning,
  isAgent,
}: ContainerActionButtonsProps) {
  const { showToast } = useToast();
  const [pendingAction, setPendingAction] = useState<ContainerAction | null>(null);

  const mutation = useMutation({
    mutationFn: (action: ContainerAction) =>
      controlContainer({ data: { host, containerId, action } }),
    onSuccess: (_, action) => {
      showToast(`Container ${ACTION_PAST[action]}`, 'success');
      setPendingAction(null);
    },
    onError: (err, action) => {
      console.error(`[ContainerActionButtons] ${action} failed:`, err);
      showToast(
        `Failed to ${action} container: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
      setPendingAction(null);
    },
  });

  function trigger(action: ContainerAction) {
    setPendingAction(action);
    mutation.mutate(action);
  }

  const isPending = mutation.isPending;

  return (
    <div className="flex items-center gap-0.5">
      <Button
        requires="write"
        tooltip="Start"
        variant="ghost"
        size="icon-sm"
        className="p-1!"
        disabled={isRunning || isPending}
        onClick={() => trigger('start')}
        aria-label="Start container"
      >
        {pendingAction === 'start' ? (
          <Spinner className="size-3.5" />
        ) : (
          <Play size={14} />
        )}
      </Button>
      <Button
        requires="write"
        tooltip="Stop"
        disabledReason={isAgent ? AGENT_STOP_REASON : undefined}
        variant="ghost"
        size="icon-sm"
        className={`p-1! ${isRunning && !isPending && !isAgent ? 'text-destructive' : ''}`}
        disabled={!isRunning || isPending || isAgent}
        onClick={() => trigger('stop')}
        aria-label="Stop container"
      >
        {pendingAction === 'stop' ? (
          <Spinner className="size-3.5" />
        ) : (
          <Square size={14} />
        )}
      </Button>
      <Button
        requires="write"
        tooltip="Restart"
        variant="ghost"
        size="icon-sm"
        className="p-1!"
        disabled={!isRunning || isPending}
        onClick={() => trigger('restart')}
        aria-label="Restart container"
      >
        {pendingAction === 'restart' ? (
          <Spinner className="size-3.5" />
        ) : (
          <RotateCcw size={14} />
        )}
      </Button>
    </div>
  );
}
