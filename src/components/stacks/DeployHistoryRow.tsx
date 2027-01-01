import { useState, type SyntheticEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible';
import { ChevronRight, GitCommit } from 'lucide-react';
import type { StackDeployRecord, DeployAction, DeployStatus } from '@/types/stacks';
import { triggerDeploy } from '@/data/stacks/functions';
import CancelDeployButton from '@/components/stacks/CancelDeployButton';
import DeployProgressPanel from '@/components/stacks/DeployProgressPanel';
import RollbackDialog from '@/components/stacks/RollbackDialog';

type TriggerDeployResult = Awaited<ReturnType<typeof triggerDeploy>>;

const PENDING_APPROVAL_LABEL = 'Pending approval';

const STATUS_COLOR: Record<DeployStatus, string> = {
  succeeded: 'var(--chart-deploy-success)',
  failed: 'var(--chart-deploy-failed)',
  pending: 'var(--chart-deploy-pending)',
  in_progress: 'var(--chart-deploy-in-progress)',
  no_change: 'var(--chart-deploy-success)',
  queued: 'var(--chart-deploy-pending)',
  cancelled: 'var(--muted-foreground)',
};

const STATUS_LABEL: Record<DeployStatus, string> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
  pending: 'Pending',
  in_progress: 'In Progress',
  no_change: 'No Changes',
  queued: 'Queued',
  cancelled: 'Cancelled',
};

const ACTION_LABEL: Record<DeployAction, string> = {
  deploy: 'Deploy',
  teardown: 'Teardown',
  update: 'Image update',
};

function getActionLabel(record: StackDeployRecord): string {
  if (record.action === 'deploy' && record.trigger === 'manual_rollback') return `Rollback to ${(record.rollbackTo ?? record.commitSha).slice(0, 7)}`;
  if (record.action === 'deploy' && record.forceRecreate) return 'Recreate';
  return ACTION_LABEL[record.action];
}

const ROLLBACK_ELIGIBLE = new Set<DeployStatus>(['succeeded', 'no_change']);

// A role-blocked action button never runs its onClick, and its reason popup is portaled but still bubbles through React, so neither can stop the click from toggling the row.
function isFromRowAction(event: SyntheticEvent): boolean {
  return event.target instanceof Element && event.target.closest('button, [data-slot="tooltip-content"]') !== null;
}

interface DeployHistoryRowProps {
  record: StackDeployRecord;
  stackName?: string;
  host?: string;
  composeDirty?: boolean;
  onRollbackComplete?: (result: TriggerDeployResult) => void;
  onRollbackError?: (err: Error) => void;
  onApprove?: (deployId: number) => void;
  onReject?: (deployId: number) => void;
  isApproving?: boolean;
  isRejecting?: boolean;
  _triggerDeploy?: typeof triggerDeploy;
}

export default function DeployHistoryRow({ record, stackName, host, composeDirty = false, onRollbackComplete, onRollbackError, onApprove, onReject, isApproving, isRejecting, _triggerDeploy }: Readonly<DeployHistoryRowProps>) {
  const isRunning = record.status === 'in_progress';
  const canExpand = isRunning || Boolean(record.logs);
  // A running deploy opens by itself, and stays open when it ends to show its output.
  const [expanded, setExpanded] = useState(isRunning);
  const [wasRunning, setWasRunning] = useState(isRunning);
  if (isRunning && !wasRunning) {
    setWasRunning(true);
    setExpanded(true);
  }
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const statusColor = STATUS_COLOR[record.status];
  const timestamp = new Date(record.createdAt);
  const canRollback = stackName !== undefined && host !== undefined && record.action === 'deploy' && ROLLBACK_ELIGIBLE.has(record.status);
  const isPending = record.status === 'pending';
  const canCancel = record.status === 'queued' || record.cancelState !== undefined;
  const showApprovalActions = isPending && (onApprove !== undefined || onReject !== undefined);

  const rollbackMutation = useMutation({
    mutationFn: () =>
      (_triggerDeploy ?? triggerDeploy)({ data: { stack: stackName!, host: host!, action: 'deploy', commitSha: record.commitSha } }),
    onSuccess: (data) => onRollbackComplete?.(data),
    onError: (err) => onRollbackError?.(err instanceof Error ? err : new Error(String(err))),
  });

  function handleRollbackConfirm() {
    setRollbackOpen(false);
    rollbackMutation.mutate();
  }

  return (
    <>
      <div className="bg-chart-bg rounded-sm overflow-hidden">
        <div
          role={canExpand ? 'button' : undefined}
          tabIndex={canExpand ? 0 : undefined}
          onClick={(e) => { if (canExpand && !isFromRowAction(e)) setExpanded(!expanded); }}
          onKeyDown={canExpand ? (e) => { if ((e.key === 'Enter' || e.key === ' ') && !isFromRowAction(e)) { e.preventDefault(); setExpanded(!expanded); } } : undefined}
          className={`flex items-center gap-x-3 gap-y-2 max-md:flex-wrap px-3 py-2 text-sm ${canExpand ? 'cursor-pointer hover:bg-accent' : ''}`}
        >
          {canExpand && (
            <ChevronRight
              size={14}
              className={`transition-transform duration-200 shrink-0 ${expanded ? 'rotate-90' : ''}`}
            />
          )}
          {!canExpand && <div className="w-3.5" />}

          <GitCommit size={14} className="opacity-60 shrink-0" />
          <code className="font-mono text-xs">{record.commitSha.substring(0, 7)}</code>

          <Badge variant="secondary" className="h-5">{getActionLabel(record)}</Badge>

          {isPending ? (
            <Badge variant="outline" className="h-5 border-warning text-warning">
              {PENDING_APPROVAL_LABEL}
            </Badge>
          ) : (
            <Badge
              variant="outline"
              className="h-5"
              style={{ color: statusColor, borderColor: statusColor }}
            >
              {STATUS_LABEL[record.status]}
            </Badge>
          )}

          <div className="flex flex-wrap items-center gap-2 max-md:w-full md:ml-auto md:flex-row-reverse md:gap-3">
            <span className="opacity-50 text-xs whitespace-nowrap md:min-w-[22ch] md:text-right md:tabular-nums">
              {timestamp.toLocaleDateString()} {timestamp.toLocaleTimeString()}
            </span>
            <div className="ml-auto flex items-center gap-2">
              {showApprovalActions && onApprove !== undefined && (
                <Button
                  requires="write"
                  size="sm"
                  className="text-xs h-6 px-2"
                  onClick={(e) => {
                    e.stopPropagation();
                    onApprove(record.id);
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                  disabled={isApproving || isRejecting}
                >
                  Approve
                </Button>
              )}
              {showApprovalActions && onReject !== undefined && (
                <Button
                  requires="write"
                  size="sm"
                  variant="outline"
                  className="text-xs h-6 px-2 text-destructive border-destructive/50 hover:border-destructive hover:bg-destructive/5"
                  onClick={(e) => {
                    e.stopPropagation();
                    onReject(record.id);
                  }}
                  onKeyDown={(e) => e.stopPropagation()}
                  disabled={isApproving || isRejecting}
                >
                  Reject
                </Button>
              )}
              {canCancel && <CancelDeployButton record={record} />}
              {canRollback && (
                <Button
                  requires="write"
                  size="sm"
                  variant="outline"
                  className="text-xs h-6 px-2 border-destructive text-destructive hover:bg-destructive/10"
                  onClick={(e) => {
                    e.stopPropagation();
                    setRollbackOpen(true);
                  }}
                  disabled={rollbackMutation.isPending}
                >
                  Rollback
                </Button>
              )}
            </div>
          </div>
        </div>

        {canExpand && (
          <Collapsible open={expanded}>
            <CollapsibleContent>
              {isRunning ? (
                <DeployProgressPanel deployId={record.id} action={record.action} host={record.host} />
              ) : (
                <pre className="px-4 py-2 text-xs font-mono whitespace-pre-wrap wrap-anywhere opacity-80 border-t border-border max-h-[200px] overflow-y-auto">
                  {record.logs}
                </pre>
              )}
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>

      {canRollback && (
        <RollbackDialog
          open={rollbackOpen}
          onClose={() => setRollbackOpen(false)}
          onConfirm={handleRollbackConfirm}
          stackName={stackName}
          commitSha={record.commitSha}
          composeDirty={composeDirty}
        />
      )}
    </>
  );
}
