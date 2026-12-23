import { RefreshCw, Trash2, Server, Pencil, KeyRound, ShieldCheck } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { RoleRequirement } from '@/hooks/useAuth'
import { shownHealthFailure } from '@/lib/hosts/agent-inventory'
import type { AgentInventoryEntry, AgentInventoryStatus, AgentRowFeedback } from '@/lib/hosts/agent-inventory'
import { hostFailureDetail, hostFailureMessage } from '@/lib/errors/host-failure-copy'
import { AGENT_ZFS_MOVED_MESSAGE } from '@/lib/zfs/node-state'

export const AGENT_UPDATE_AVAILABLE_MESSAGE =
  'A newer agent image is available for this host. Select Update agent to apply it.'

export const AGENT_STORED_VERSION_MESSAGE =
  'Last version the agent reported. It is not online right now, so this may be out of date.'

const STATUS_BADGE: Record<AgentInventoryStatus, { label: string; variant: 'success' | 'destructive' | 'warning' | 'outline' }> = {
  online: { label: 'Online', variant: 'success' },
  offline: { label: 'Offline', variant: 'destructive' },
  unreachable: { label: 'Unreachable', variant: 'warning' },
  'awaiting-enrollment': { label: 'Awaiting enrollment', variant: 'warning' },
  unknown: { label: 'Unknown', variant: 'outline' },
}

/** A never-verified host with no probe result yet reads as Awaiting enrollment, the state its row can act on. */
export function shownStatus(agent: Pick<AgentInventoryEntry, 'status' | 'pending'>): AgentInventoryStatus {
  return agent.pending && agent.status === 'unknown' ? 'awaiting-enrollment' : agent.status
}

function StatusBadge({ status }: { status: AgentInventoryStatus }) {
  const { label, variant } = STATUS_BADGE[status]
  return <Badge variant={variant} className="text-[10px]">{label}</Badge>
}

function UpdateAvailableBadge() {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge variant="warning" className="h-4 text-[10px]" aria-label="agent update available">
            agent update available
          </Badge>
        }
      />
      <TooltipContent>{AGENT_UPDATE_AVAILABLE_MESSAGE}</TooltipContent>
    </Tooltip>
  )
}

function VersionCell({ agent }: { agent: AgentInventoryEntry }) {
  if (!agent.version) {
    return <span className="text-xs text-muted-foreground">Agent version unknown</span>
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="text-xs font-mono whitespace-nowrap">Agent v{agent.version}</span>
      {agent.status !== 'online' && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge variant="outline" className="h-4 text-[10px]" aria-label="stored version">
                stored
              </Badge>
            }
          />
          <TooltipContent>{AGENT_STORED_VERSION_MESSAGE}</TooltipContent>
        </Tooltip>
      )}
    </span>
  )
}

export function agentTagTooltip(agent: Pick<AgentInventoryEntry, 'agentImage' | 'agentImageTag'>, expectedImageTag: string): string {
  const reference = agent.agentImage ?? agent.agentImageTag ?? 'unknown image'
  if (agent.agentImageTag === expectedImageTag) return reference
  return `${reference} does not match this dashboard's ${expectedImageTag} channel`
}

function AgentTagBadge({ agent, expectedImageTag }: { agent: AgentInventoryEntry; expectedImageTag: string }) {
  const matches = agent.agentImageTag === expectedImageTag
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge
            variant={matches ? 'outline' : 'warning'}
            className="h-4 max-w-40 truncate text-[10px]"
            aria-label="agent image tag"
          >
            {agent.agentImageTag}
          </Badge>
        }
      />
      <TooltipContent>{agentTagTooltip(agent, expectedImageTag)}</TooltipContent>
    </Tooltip>
  )
}

function AgentFailure({ failure }: { failure: NonNullable<AgentInventoryEntry['failure']> }) {
  const detail = hostFailureDetail(failure.code, failure.message)
  return (
    <>
      <p className="text-xs text-muted-foreground break-words">{hostFailureMessage(failure.code)}</p>
      {detail && (
        <p className="text-xs font-mono text-muted-foreground line-clamp-2 break-words" title={detail}>{detail}</p>
      )}
    </>
  )
}

interface IconActionProps {
  tooltip: string
  ariaLabel: string
  disabled: boolean
  onClick: () => void
  className?: string
  requires: RoleRequirement
  children: React.ReactNode
}

function IconAction({ tooltip, ariaLabel, disabled, onClick, className, requires, children }: IconActionProps) {
  return (
    <Button
      requires={requires}
      tooltip={tooltip}
      variant="ghost"
      size="icon-sm"
      className={className ?? 'text-foreground'}
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
    >
      {children}
    </Button>
  )
}

export interface DockerHostRowProps {
  agent: AgentInventoryEntry
  expectedImageTag: string
  isUpdating: boolean
  isChecking: boolean
  isRemoving: boolean
  isEnrolling: boolean
  feedback: AgentRowFeedback | undefined
  /** The Add Docker host dialog is open for this host and shows its failure. */
  failuresInDialog: boolean
  needsZfsNode: boolean
  onUpdate: () => void
  onHealthCheck: () => void
  onEdit: () => void
  onRemove: () => void
  onKeypair: () => void
  onRotateTls: () => void
  onFinishSetup: () => void
}

function feedbackClass(severity: AgentRowFeedback['severity']): string {
  if (severity === 'error') return 'text-xs text-destructive mt-1.5'
  if (severity === 'success') return 'text-xs text-success mt-1.5'
  if (severity === 'warning') return 'text-xs text-warning mt-1.5'
  return 'text-xs text-muted-foreground mt-1.5'
}

export default function DockerHostRow({
  agent,
  expectedImageTag,
  isUpdating,
  isChecking,
  isRemoving,
  isEnrolling,
  feedback: hostFeedback,
  failuresInDialog,
  needsZfsNode,
  onUpdate,
  onHealthCheck,
  onEdit,
  onRemove,
  onKeypair,
  onRotateTls,
  onFinishSetup,
}: Readonly<DockerHostRowProps>) {
  const busy = isChecking || isRemoving || isEnrolling
  const cannotEnroll = busy || isUpdating
  const failed = hostFeedback?.severity === 'error'
  const feedback = failed && failuresInDialog ? undefined : hostFeedback
  const healthFailure = failed || failuresInDialog ? null : shownHealthFailure(agent)
  return (
    <div className="px-4 py-3 border-b border-border last:border-0" data-testid={`agent-row-${agent.name}`}>
      <div className="flex flex-wrap items-center gap-3">
        <Server size={16} className="text-muted-foreground shrink-0" aria-hidden />
        <div className="flex-1 min-w-48">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-sm font-semibold min-w-0 break-all">{agent.name}</p>
            <StatusBadge status={shownStatus(agent)} />
            <VersionCell agent={agent} />
            {agent.agentImageTag && <AgentTagBadge agent={agent} expectedImageTag={expectedImageTag} />}
            {agent.agentOutOfDate && <UpdateAvailableBadge />}
          </div>
          <span className="text-xs font-mono text-muted-foreground block truncate">{agent.agentUrl}</span>
          {healthFailure && <AgentFailure failure={healthFailure} />}
          {needsZfsNode && (
            <p className="text-xs text-muted-foreground break-words" data-testid={`agent-zfs-moved-${agent.name}`}>{AGENT_ZFS_MOVED_MESSAGE}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0 ml-auto">
          {agent.pending && (
            <Button requires="admin" size="sm" variant="outline" disabled={cannotEnroll} onClick={onFinishSetup} aria-label={`Finish setup of ${agent.name}`}>
              Finish setup
            </Button>
          )}
          <div className="flex items-center gap-2">
            <Button
              requires="admin"
              size="sm"
              variant="outline"
              disabled={busy || isUpdating}
              onClick={onUpdate}
              aria-label={`Update agent on ${agent.name}`}
            >
              {isUpdating ? <Spinner className="size-3.5" /> : <RefreshCw size={14} />}
              <span className="ml-1">Update agent</span>
            </Button>
            <Button requires="write" size="sm" variant="outline" disabled={busy} onClick={onHealthCheck} aria-label={`Check ${agent.name}`}>
              {isChecking ? <Spinner className="size-3.5" /> : <RefreshCw size={14} />}
              <span className="ml-1">Check</span>
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <IconAction tooltip="Edit host" ariaLabel={`Edit ${agent.name}`} disabled={busy} onClick={onEdit} requires="admin">
              <Pencil size={14} />
            </IconAction>
            <IconAction tooltip="Agent keypair" ariaLabel={`Agent keypair of ${agent.name}`} disabled={busy} onClick={onKeypair} requires="admin">
              <KeyRound size={14} />
            </IconAction>
            {!agent.pending && agent.agentUrl !== '' && (
              <IconAction tooltip="Rotate TLS" ariaLabel={`Rotate TLS on ${agent.name}`} disabled={cannotEnroll} onClick={onRotateTls} requires="admin">
                {isEnrolling ? <Spinner className="size-3.5" /> : <ShieldCheck size={14} />}
              </IconAction>
            )}
            <IconAction
              tooltip="Remove host"
              ariaLabel={`Remove ${agent.name}`}
              disabled={busy}
              onClick={onRemove}
              className="text-destructive"
              requires="admin"
            >
              <Trash2 size={14} />
            </IconAction>
          </div>
        </div>
      </div>
      {feedback && (
        <p role="status" aria-live="polite" className={feedbackClass(feedback.severity)}>
          {feedback.message}
        </p>
      )}
    </div>
  )
}
