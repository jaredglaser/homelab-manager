import { Alert, AlertTitle } from '@/components/ui/alert';
import StackDriftActions from '@/components/stacks/StackDriftActions';
import type { StackDriftItem } from '@/types/stacks';

type RepoStackDriftItem = Exclude<StackDriftItem, { kind: 'untracked' }>;

interface StackDriftWarningProps {
  item: RepoStackDriftItem;
}

function describeDrift(item: RepoStackDriftItem): string {
  switch (item.kind) {
    case 'content':
      return `The compose file on ${item.host} is different from the one in the repo.`;
    case 'ghost':
      return `This stack is in the repo but missing on ${item.host}.`;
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
