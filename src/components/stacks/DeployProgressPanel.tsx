import type { ComposeContainerProgress, ComposeImageProgress } from '@homelab-manager/agent/types/protocol';
import { Progress } from '@/components/ui/progress';
import { useDeployProgress } from '@/hooks/useDeployProgress';
import {
  containerProgressText,
  deployStepText,
  hasKnownSize,
  hiddenText,
  imageProgressText,
  outdatedAgentText,
  stillText,
} from '@/lib/stacks/deploy-progress-text';
import { cn } from '@/lib/utils/cn';
import type { DeployAction } from '@/types/stacks';

const CONTAINER_DOT: Record<ComposeContainerProgress['state'], string> = {
  not_started: 'bg-border',
  replacing: 'bg-primary',
  starting: 'bg-primary',
  waiting_healthy: 'bg-primary',
  waiting_finished: 'bg-primary',
  started: 'bg-success',
  running: 'bg-success',
  healthy: 'bg-success',
  finished: 'bg-success',
  removing: 'bg-primary',
  removed: 'bg-border',
  failed: 'bg-destructive',
};

function placeInList({ state, bytes }: ComposeImageProgress): number {
  if (state === 'downloaded') return 2;
  return state === 'waiting' && bytes === 0 ? 1 : 0;
}

/** On a phone, a long list of waiting and finished images would push the running ones out of view. */
function runningFirst(images: ComposeImageProgress[]): ComposeImageProgress[] {
  return [...images].sort((a, b) => placeInList(a) - placeInList(b));
}

/** On a phone only the last part has room, and it is the one that tells the images of a registry apart. */
function ImageName({ name }: Readonly<{ name: string }>) {
  const lastPart = name.lastIndexOf('/') + 1;
  return (
    <code title={name} className="truncate font-mono text-foreground">
      {lastPart > 0 && (
        <>
          <span className="max-sm:hidden">{name.slice(0, lastPart)}</span>
          <span aria-hidden className="sm:hidden">…/</span>
        </>
      )}
      {name.slice(lastPart)}
    </code>
  );
}

function ImageRow({ image }: Readonly<{ image: ComposeImageProgress }>) {
  const still = stillText(image);
  const note = still ?? hiddenText(image);
  return (
    <li className="col-span-full grid grid-cols-subgrid items-center gap-y-0.5 text-xs text-muted-foreground">
      <ImageName name={image.name} />
      {hasKnownSize(image) ? (
        <span className="flex items-center gap-2">
          <Progress
            value={Math.round(image.fraction * 100)}
            aria-label={image.name}
            className="w-12 bg-border sm:w-25"
            indicatorClassName={cn('duration-500 ease-linear', still ? 'bg-warning' : 'bg-primary')}
          />
          <span className="min-w-[15ch] text-right tabular-nums">{imageProgressText(image)}</span>
        </span>
      ) : (
        <span className={cn('tabular-nums max-sm:text-right', image.state === 'failed' && 'text-destructive')}>{imageProgressText(image)}</span>
      )}
      {note && <span className={cn('max-sm:col-span-full', still && 'text-warning')}>{note}</span>}
    </li>
  );
}

function ContainerRow({ container }: Readonly<{ container: ComposeContainerProgress }>) {
  return (
    <li className="flex items-baseline gap-x-3">
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', CONTAINER_DOT[container.state])} />
      <code className="font-mono text-xs wrap-anywhere">{container.name}</code>
      <span className="text-xs tabular-nums text-muted-foreground">{containerProgressText(container)}</span>
    </li>
  );
}

interface DeployProgressPanelProps {
  deployId: number;
  action: DeployAction;
  host: string;
}

export default function DeployProgressPanel({ deployId, action, host }: Readonly<DeployProgressPanelProps>) {
  const progress = useDeployProgress(deployId);
  const images = progress?.phase === 'pull' ? runningFirst(progress.images) : [];
  const containers = progress?.phase === 'prepare' || progress?.phase === 'up' ? progress.containers : [];
  const lines = progress?.lines ?? [];
  return (
    <div className="flex flex-col gap-3 border-t border-border px-4 py-3">
      <p className="text-sm">{deployStepText(progress, action)}</p>
      {progress?.agentOutdated && <p className="text-xs text-muted-foreground">{outdatedAgentText(host)}</p>}
      {images.length > 0 && (
        <ul className="grid grid-cols-[minmax(0,1fr)_max-content] gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,max-content)_max-content_1fr]">
          {images.map((image) => <ImageRow key={image.name} image={image} />)}
        </ul>
      )}
      {containers.length > 0 && (
        <ul className="flex flex-col gap-2">
          {containers.map((container) => <ContainerRow key={container.name} container={container} />)}
        </ul>
      )}
      {lines.length > 0 && (
        // Reversed, because the browser then keeps the newest line in view.
        <div className="flex max-h-[200px] flex-col-reverse overflow-y-auto">
          <pre className="font-mono text-xs whitespace-pre-wrap wrap-anywhere opacity-80">{lines.join('\n')}</pre>
        </div>
      )}
    </div>
  );
}
