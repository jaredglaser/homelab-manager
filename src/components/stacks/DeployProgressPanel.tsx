import type { ComposeContainerProgress, ComposeImageProgress } from '@homelab-manager/agent/types/protocol';
import { Progress } from '@/components/ui/progress';
import { useDeployProgress } from '@/hooks/useDeployProgress';
import {
  containerProgressText,
  deployStepText,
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

function imageBarColor(image: ComposeImageProgress, still: boolean): string {
  if (image.state === 'downloaded') return 'bg-success';
  if (image.state === 'failed') return 'bg-destructive';
  return still ? 'bg-warning' : 'bg-primary';
}

function placeInList({ state, bytes }: ComposeImageProgress): number {
  if (state === 'downloaded') return 2;
  return state === 'waiting' && bytes === 0 ? 1 : 0;
}

/** On a phone, a long list of waiting and finished images would push the running ones out of view. */
function runningFirst(images: ComposeImageProgress[]): ComposeImageProgress[] {
  return [...images].sort((a, b) => placeInList(a) - placeInList(b));
}

function ImageRow({ image }: Readonly<{ image: ComposeImageProgress }>) {
  const still = stillText(image);
  return (
    <li className="flex flex-col gap-1.5">
      <div className="flex flex-col gap-x-4 sm:flex-row sm:items-baseline sm:justify-between">
        <code className="font-mono text-xs wrap-anywhere">{image.name}</code>
        <span className="text-xs tabular-nums text-muted-foreground">{imageProgressText(image)}</span>
      </div>
      {image.state !== 'hidden' && (
        <Progress
          value={Math.round(image.fraction * 100)}
          aria-label={image.name}
          className="bg-border"
          indicatorClassName={cn('duration-500 ease-linear', imageBarColor(image, still !== null))}
        />
      )}
      {still && <span className="text-xs text-warning">{still}</span>}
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
        <ul className="flex flex-col gap-3">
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
