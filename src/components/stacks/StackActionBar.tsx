import { Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { ActionBar } from '@/components/ui/action-bar';
import { Spinner } from '@/components/ui/spinner';
import type { DeployAction } from '@/lib/deploy/types';

/** A deploy_history row the server still counts as active for this stack+host. */
export interface ActiveDeployInfo {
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

const ACTION_LABELS: Record<DeployAction, string> = {
  deploy: 'Deploy',
  update: 'Image update',
  teardown: 'Teardown',
};

function describeActiveDeploy(active: ActiveDeployInfo): string {
  const label = ACTION_LABELS[active.action];
  return active.status === 'pending'
    ? `${label} awaiting approval in the Deploys tab`
    : `${label} in progress`;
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
        <>
          {activeDeploy.status === 'in_progress' && <Spinner className="size-3" />}
          {describeActiveDeploy(activeDeploy)}
        </>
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
