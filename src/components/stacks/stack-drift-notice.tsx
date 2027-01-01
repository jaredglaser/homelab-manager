import StackDriftActions from '@/components/stacks/StackDriftActions';
import type { Notice } from '@/components/ui/minimizable-notices';
import type { StackDriftItem } from '@/types/stacks';

type RepoStackDriftItem = Exclude<StackDriftItem, { kind: 'untracked' }>;

function describeDrift(item: RepoStackDriftItem): string {
  switch (item.kind) {
    case 'content':
      return `The compose file on ${item.host} is different from the one in the repo.`;
    case 'ghost':
      return `This stack is in the repo but missing on ${item.host}.`;
  }
}

export function stackDriftNotice(item: RepoStackDriftItem): Notice {
  return {
    // Saving in the app changes the repo's file, which is still the same problem. Another edit on the host is a new one.
    problem: item.kind === 'content' ? `content:${item.agentComposeHash}` : item.kind,
    severity: 'warning',
    title: describeDrift(item),
    shortTitle: 'Out of sync',
    actions: <StackDriftActions item={item} />,
  };
}
