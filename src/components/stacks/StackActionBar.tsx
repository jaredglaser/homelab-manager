import { useState } from 'react';
import { Ellipsis, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { useIsPhone } from '@/hooks/useMediaQuery';
import { cn } from '@/lib/utils/cn';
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

function ActiveDeployStatus({ activeDeploy, className }: Readonly<{ activeDeploy: ActiveDeployInfo; className?: string }>) {
  return (
    <span role="status" className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)}>
      {activeDeploy.status === 'in_progress' && <Spinner className="size-3" />}
      {describeActiveDeploy(activeDeploy)}
    </span>
  );
}

const REMOVES_CONTAINERS = 'text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5';

export default function StackActionBar({
  onDeploy,
  onUpdate,
  onTeardown,
  onDelete,
  isDeploying,
  activeDeploy = null,
}: StackActionBarProps) {
  const isPhone = useIsPhone();
  const [moreOpen, setMoreOpen] = useState(false);
  const blocked = isDeploying || activeDeploy !== null;

  const updateButton = (className: string) => (
    <Button
      requires="write"
      tooltip="Pulls newer images for every service and recreates containers whose image changed. Also applies any undeployed compose changes."
      variant="secondary"
      size="sm"
      disabled={blocked}
      onClick={() => { setMoreOpen(false); onUpdate(); }}
      className={className}
    >
      <RefreshCw size={14} />
      Update images
    </Button>
  );
  const teardown = (
    <Button requires="write" variant="outline" size="sm" disabled={blocked} onClick={() => { setMoreOpen(false); onTeardown(); }} className={REMOVES_CONTAINERS}>
      <Square size={14} />
      Teardown
    </Button>
  );
  const deleteStack = (
    <Button requires="write" variant="outline" size="sm" disabled={blocked} onClick={() => { setMoreOpen(false); onDelete(); }} className={cn(REMOVES_CONTAINERS, !isPhone && 'ml-auto')}>
      <Trash2 size={14} />
      Delete Stack
    </Button>
  );

  return (
    <div className="flex flex-wrap items-center gap-2 sideways:flex-nowrap">
      <Button requires="write" size="sm" disabled={blocked} onClick={onDeploy} className="max-sm:flex-1">
        {isDeploying ? <Spinner className="size-3.5" /> : <Play size={14} />}
        Deploy
      </Button>

      {updateButton('max-sm:flex-1 sideways:hidden')}

      {isPhone && activeDeploy && <ActiveDeployStatus activeDeploy={activeDeploy} className="order-first basis-full sideways:hidden" />}
      {isPhone ? (
        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger render={<Button variant="ghost" size="icon-sm" className="text-foreground" aria-label="More actions" />}>
            <Ellipsis />
          </PopoverTrigger>
          <PopoverContent align="end" className="flex max-w-60 flex-col gap-3">
            {activeDeploy && <ActiveDeployStatus activeDeploy={activeDeploy} className="hidden sideways:flex" />}
            {updateButton('hidden sideways:inline-flex')}
            {teardown}
            {deleteStack}
          </PopoverContent>
        </Popover>
      ) : (
        <>
          {teardown}
          {activeDeploy && <ActiveDeployStatus activeDeploy={activeDeploy} className="max-lg:order-first max-lg:basis-full" />}
          {deleteStack}
        </>
      )}
    </div>
  );
}
