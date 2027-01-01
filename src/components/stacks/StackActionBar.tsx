import { Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { ActionBar } from '@/components/ui/action-bar';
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
  return (
    <ActionBar
      requires="write"
      disabled={isDeploying || activeDeploy !== null}
      status={activeDeploy && (
        activeDeploy.status === 'in_progress'
          ? <RunningDeployStatus key={activeDeploy.id} {...activeDeploy} />
          : `${ACTION_LABELS[activeDeploy.action]} awaiting approval in the Deploys tab`
      )}
      actions={[
        { label: 'Deploy', look: 'main', icon: isDeploying ? <Spinner className="size-3.5" /> : <Play size={14} />, onClick: onDeploy },
        {
          label: 'Update images',
          look: 'normal',
          icon: <RefreshCw size={14} />,
          tooltip: 'Pulls newer images for every service and recreates containers whose image changed. Also applies any undeployed compose changes.',
          inMenuOn: 'landscape-mobile',
          onClick: onUpdate,
        },
        { label: 'Teardown', look: 'danger', icon: <Square size={14} />, inMenuOn: 'mobile', onClick: onTeardown },
        { label: 'Delete Stack', look: 'danger', icon: <Trash2 size={14} />, inMenuOn: 'mobile', apart: true, onClick: onDelete },
      ]}
    />
  );
}
