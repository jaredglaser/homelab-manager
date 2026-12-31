import type { ReactNode } from 'react';
import StackDriftActions from '@/components/stacks/StackDriftActions';
import { MinimizableNotice, NoticePanel } from '@/components/ui/minimizable-notice';
import { useMinimizedNotice } from '@/hooks/useMinimizedNotice';
import type { StackDriftItem } from '@/types/stacks';

type RepoStackDriftItem = Exclude<StackDriftItem, { kind: 'untracked' }>;

interface StackDriftWarningProps {
  stackId: string;
  item: RepoStackDriftItem | undefined;
  /** The page header, which holds the NoticeToggle. */
  header: ReactNode;
}

function describeDrift(item: RepoStackDriftItem): string {
  switch (item.kind) {
    case 'content':
      return `The compose file on ${item.host} is different from the one in the repo.`;
    case 'ghost':
      return `This stack is in the repo but missing on ${item.host}.`;
  }
}

/** Changes when either side's compose file changes, so an edit on the host opens a minimized warning again. */
function driftProblem(item: RepoStackDriftItem): string {
  return [item.kind, item.repoComposeHash, item.kind === 'content' ? item.agentComposeHash : ''].join(':');
}

export default function StackDriftWarning({ stackId, item, header }: Readonly<StackDriftWarningProps>) {
  const minimizedNotice = useMinimizedNotice(`stack-drift/${stackId}`, item ? driftProblem(item) : '');
  return (
    <MinimizableNotice
      notice={item ? { ...minimizedNotice, variant: 'warning', title: describeDrift(item), shortTitle: 'Out of sync' } : null}
      className="sideways:contents"
    >
      {header}
      {item && (
        <NoticePanel className="sideways:col-span-full sideways:row-start-2 typing:hidden">
          <StackDriftActions item={item} />
        </NoticePanel>
      )}
    </MinimizableNotice>
  );
}
