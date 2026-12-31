import { Alert, AlertTitle } from '@/components/ui/alert';
import StackDriftActions from '@/components/stacks/StackDriftActions';
import type { StackDriftItem } from '@/types/stacks';
import { getStackDriftKindLabel } from '@/lib/stacks/stack-drift-service';

interface StackDriftWarningProps {
  item: StackDriftItem;
}

function describeDrift(item: StackDriftItem): string {
  switch (item.kind) {
    case 'content':
      return `The compose file on ${item.host} is different from the one in the repo.`;
    case 'ghost':
      return `This stack is in the repo but missing on ${item.host}.`;
    case 'untracked':
      return `This stack has ${getStackDriftKindLabel(item.kind)} drift.`;
  }
}

export default function StackDriftWarning({ item }: StackDriftWarningProps) {
  return (
    <Alert variant="warning" className="block">
      <div className="flex flex-col gap-3">
        <AlertTitle className="line-clamp-none">{describeDrift(item)}</AlertTitle>
        <StackDriftActions item={item} />
      </div>
    </Alert>
  );
}
