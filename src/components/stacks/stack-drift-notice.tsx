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
    // The hashes are part of the problem, so another edit on either side opens a minimized warning again.
    problem: [item.kind, item.repoComposeHash, item.kind === 'content' ? item.agentComposeHash : ''].join(':'),
    severity: 'warning',
    title: describeDrift(item),
    shortTitle: 'Out of sync',
    actions: <StackDriftActions item={item} />,
  };
}
