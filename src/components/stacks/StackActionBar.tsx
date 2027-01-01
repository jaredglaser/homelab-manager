import { Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useDeployProgress } from '@/hooks/useDeployProgress';
import type { DeployAction } from '@/lib/deploy/types';
import { ACTION_LABELS, deployStepText, formatElapsed } from '@/lib/stacks/deploy-progress-text';

/** A deploy_history row the server still counts as active for this stack+host. */
export interface ActiveDeployInfo {
  id: number;
  status: 'pending' | 'in_progress';
  action: DeployAction;
}

interface StackActionBarProps {
  onDeploy: () => void;
  onUpdate: () => void;
  onTeardown: () => void;
  onDelete: () => void;
  isDeploying: boolean;
  activeDeploy?: ActiveDeployInfo | null;
}

function RunningDeployStatus({ id, action }: Readonly<ActiveDeployInfo>) {
  const progress = useDeployProgress(id);
  return (
    <>
      <Spinner className="size-3" />
      <span>
        {deployStepText(progress, action)}
        {/* Hidden, because a screen reader would otherwise read the status out every second. */}
        {progress && <span aria-hidden className="tabular-nums">, {formatElapsed(progress.elapsedMs)}</span>}
      </span>
    </>
  );
}

export default function StackActionBar({
  onDeploy,
  onUpdate,
  onTeardown,
  onDelete,
  isDeploying,
  activeDeploy = null,
}: StackActionBarProps) {
  const blocked = isDeploying || activeDeploy !== null;
  return (
    <div className="grid gap-2 min-[360px]:grid-cols-2 sm:flex sm:flex-wrap sm:items-center">
      <Button requires="write" size="sm" disabled={blocked} onClick={onDeploy}>
        {isDeploying ? <Spinner className="size-3.5" /> : <Play size={14} />}
        Deploy
      </Button>

      <Button
        requires="write"
        tooltip="Pulls newer images for every service and recreates containers whose image changed. Also applies any undeployed compose changes."
        variant="secondary"
        size="sm"
        disabled={blocked}
        onClick={onUpdate}
      >
        <RefreshCw size={14} />
        Update images
      </Button>

      <Button
        requires="write"
        variant="outline"
        size="sm"
        disabled={blocked}
        onClick={onTeardown}
        className="text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5"
      >
        <Square size={14} />
        Teardown
      </Button>

      {activeDeploy && (
        <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground max-lg:order-first max-lg:col-span-full max-lg:basis-full">
          {activeDeploy.status === 'in_progress'
            ? <RunningDeployStatus key={activeDeploy.id} {...activeDeploy} />
            : `${ACTION_LABELS[activeDeploy.action]} awaiting approval in the Deploys tab`}
        </span>
      )}

      <Button
        requires="write"
        variant="outline"
        size="sm"
        disabled={blocked}
        onClick={onDelete}
        className="text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5 sm:ml-auto"
      >
        <Trash2 size={14} />
        Delete Stack
      </Button>
    </div>
  );
}
