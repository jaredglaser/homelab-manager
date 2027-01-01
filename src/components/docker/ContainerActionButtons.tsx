import { useState } from 'react';
import { cn } from '@/lib/utils/cn';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Play, Square, RotateCcw } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/hooks/toastAtom';
import { controlContainer } from '@/data/docker/functions';

interface ContainerActionButtonsProps {
  containerId: string;
  containerName: string;
  host: string;
  isRunning: boolean;
  className?: string;
}

type ContainerAction = 'start' | 'stop' | 'restart';

const ACTION_PAST: Record<ContainerAction, string> = {
  start: 'started',
  stop: 'stopped',
  restart: 'restarted',
};

const CONFIRM_LABEL = { stop: 'Stop', restart: 'Restart' } as const;

export default function ContainerActionButtons({
  containerId,
  containerName,
  host,
  isRunning,
  className,
}: ContainerActionButtonsProps) {
  const { showToast } = useToast();
  const [pendingAction, setPendingAction] = useState<ContainerAction | null>(null);
  const [asking, setAsking] = useState<keyof typeof CONFIRM_LABEL | null>(null);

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
  const confirmLabel = asking ? CONFIRM_LABEL[asking] : '';

  return (
    <div className={cn('flex items-center gap-0.5', className)}>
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
        variant="ghost"
        size="icon-sm"
        className={`p-1! ${isRunning && !isPending ? 'text-destructive' : ''}`}
        disabled={!isRunning || isPending}
        onClick={() => setAsking('stop')}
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
        onClick={() => setAsking('restart')}
        aria-label="Restart container"
      >
        {pendingAction === 'restart' ? (
          <Spinner className="size-3.5" />
        ) : (
          <RotateCcw size={14} />
        )}
      </Button>
      <ConfirmDialog
        open={asking !== null}
        title={`${confirmLabel} ${containerName}?`}
        confirmLabel={confirmLabel}
        busy={false}
        onConfirm={() => {
          setAsking(null);
          if (asking) trigger(asking);
        }}
        onClose={() => setAsking(null)}
      />
    </div>
  );
}
