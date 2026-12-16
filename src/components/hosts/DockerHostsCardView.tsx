import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { useState } from 'react'
import { Plus, RefreshCw, TriangleAlert } from 'lucide-react'

import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import type { AgentRowFeedback } from '@/hooks/useAgentInventory'
import { DEFAULT_AGENT_IMAGE_TAG, getAgentImage, getAgentImageTag } from '@/lib/hosts/host-utils'
import { agentNeedsZfsNode, type ZfsNodeSummary } from '@/lib/zfs/node-state'
import DockerHostRow, { AGENT_UPDATE_AVAILABLE_MESSAGE } from '@/components/hosts/DockerHostRow'
import { KeypairDialog } from '@/components/hosts/KeypairDialog'
import { RemoveDialog, EditDialog, PlaintextEnrollDialog } from '@/components/hosts/HostDialogs'
import AddHostWizard, { type PendingHostState } from '@/components/hosts/AddHostWizard'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'

export const DOCKER_HOSTS_HEADING = 'Docker hosts'
export const ADD_DOCKER_HOST_LABEL = 'Add Docker host'
export const NO_DOCKER_HOSTS_MESSAGE = 'No Docker hosts yet. Add one to watch its containers and deploy stacks to it.'

export interface AddHostDialogState {
  /** Changes on every open, so each open starts the wizard from its first state. */
  key: number
  /** The half-set-up host being finished, or null for a new host. */
  resume: { id: number; name: string } | null
}

export interface DockerHostsCardViewProps {
  agents: AgentInventoryEntry[]
  isLoading: boolean
  isError: boolean
  onRetry: () => void
  updatingHostIds: ReadonlySet<number>
  enrollingHostIds: ReadonlySet<number>
  feedbackByHost: Record<number, AgentRowFeedback>
  /** null until the ZFS node list has loaded, so no agent is told to add a node it may already have. */
  zfsNodes?: readonly Pick<ZfsNodeSummary, 'name' | 'address'>[] | null
  onUpdateAgent: (hostId: number) => void
  addDialog: AddHostDialogState | null
  onOpenAdd: () => void
  onFinishSetup: (host: AgentInventoryEntry) => void
  onCloseAdd: () => void
  isCreating: boolean
  isProvisioning: boolean
  provisionError: TlsFailureGuidance | null
  pendingHost: PendingHostState | null
  onCreateHost: (name: string, capabilities: { docker: boolean }) => Promise<ServerFailureCopy | null>
  onVerify: (hostId: number, agentUrl: string) => Promise<ServerFailureCopy | null>
  onDiscard: () => void
  onRemove: (hostId: number) => void
  removingHostId: number | null
  onUpdate: (hostId: number, name: string, agentUrl: string) => Promise<ServerFailureCopy | null>
  isUpdating: boolean
  onHealthCheck: (hostId: number) => void
  checkingHostIds: Set<number>
  onViewKeypair: (hostId: number) => void
  keypairLoading: boolean
  onRotateKeypair: (hostId: number) => void
  keypairRotating: boolean
  keypairJwkJson: string | null
  /** Absent when the host has no pinned certificate to fingerprint. */
  keypairFingerprint?: string | null
  onRotateTls: (host: AgentInventoryEntry) => void
  /** The host whose agent answered Rotate TLS over plain HTTP, waiting for the operator's answer. */
  plaintextConfirmHost: { id: number; name: string } | null
  onConfirmPlaintextEnrollment: (host: { id: number; name: string }) => void
  onCancelPlaintextEnrollment: () => void
}

export interface AgentChannelBuckets {
  mismatched: AgentInventoryEntry[]
  /** Healthy hosts with no usable tag, whether the agent sent none or sent one we rejected. */
  unreported: AgentInventoryEntry[]
}

// `@` separates a digest in a Docker reference and appears nowhere else in one. Read the
// pin off the image itself: a null tag also covers a malformed one and a tag this app
// rejected as oversized, and inferring "digest-pinned" from those would hide the host.
function isDigestPinned(image: string | null): boolean {
  return image !== null && image.includes('@')
}

export function bucketHostsByAgentChannel(hosts: AgentInventoryEntry[], expectedTag: string): AgentChannelBuckets {
  const mismatched: AgentInventoryEntry[] = []
  const unreported: AgentInventoryEntry[] = []

  for (const host of hosts) {
    if (host.agentImageTag !== null) {
      if (host.agentImageTag !== expectedTag) mismatched.push(host)
    } else if (host.status === 'online' && !isDigestPinned(host.agentImage)) {
      // Silence from a host we could not reach says nothing about its agent.
      unreported.push(host)
    }
  }

  return { mismatched, unreported }
}

export interface AgentChannelNoticeProps extends AgentChannelBuckets {
  expectedTag: string
  agentImage: string
}

function noticeTitle({ expectedTag, mismatched, unreported }: AgentChannelNoticeProps): string {
  if (mismatched.length > 0) {
    const plural = mismatched.length === 1 ? 'host is' : 'hosts are'
    return `${mismatched.length} ${plural} not on the ${expectedTag} channel`
  }
  if (unreported.length > 0) {
    const plural = unreported.length === 1 ? 'host has' : 'hosts have'
    return `${unreported.length} ${plural} not reported a usable image tag`
  }
  return `Agents pinned to the ${expectedTag} channel`
}

export function AgentChannelNotice(props: Readonly<AgentChannelNoticeProps>) {
  const { expectedTag, agentImage, mismatched, unreported } = props

  return (
    <Alert variant={mismatched.length > 0 ? 'warning' : 'info'}>
      <AlertTitle className="line-clamp-none">{noticeTitle(props)}</AlertTitle>
      <AlertDescription>
        {expectedTag !== DEFAULT_AGENT_IMAGE_TAG && (
          <p>
            This dashboard is a <code className="font-mono">{expectedTag}</code> build, so hosts you add here
            are enrolled on <code className="font-mono">{agentImage}</code>.
          </p>
        )}
        {mismatched.length > 0 && (
          <>
            <ul className="list-disc pl-5">
              {mismatched.map((host) => (
                <li key={host.id}>
                  <span className="font-semibold">{host.name}</span> is running{' '}
                  <code className="font-mono break-all">{host.agentImage ?? host.agentImageTag}</code>
                </li>
              ))}
            </ul>
            <p>
              To move a host, set <code className="font-mono">AGENT_IMAGE</code> to the{' '}
              <code className="font-mono">{expectedTag}</code> tag in its{' '}
              <code className="font-mono">.env</code>, then run{' '}
              <code className="font-mono">docker compose up -d</code> on the host.
            </p>
          </>
        )}

        {unreported.length > 0 && (
          <p>
            No usable image tag from {unreported.map((host) => host.name).join(', ')}. Their agent predates
            image reporting, or it has no <code className="font-mono">AGENT_IMAGE</code> set and no Docker socket
            to inspect itself through. Add{' '}
            <code className="font-mono">AGENT_IMAGE: $&#123;AGENT_IMAGE&#125;</code> to the agent service in that
            host&apos;s compose file, then run <code className="font-mono">docker compose up -d</code>.
          </p>
        )}
      </AlertDescription>
    </Alert>
  )
}

export function DockerHostsCardView({
  agents,
  isLoading,
  isError,
  onRetry,
  updatingHostIds,
  enrollingHostIds,
  feedbackByHost,
  zfsNodes = [],
  onUpdateAgent,
  addDialog,
  onOpenAdd,
  onFinishSetup,
  onCloseAdd,
  isCreating,
  isProvisioning,
  provisionError,
  pendingHost,
  onCreateHost,
  onVerify,
  onDiscard,
  onRemove,
  removingHostId,
  onUpdate,
  isUpdating,
  onHealthCheck,
  checkingHostIds,
  onViewKeypair,
  keypairLoading,
  onRotateKeypair,
  keypairRotating,
  keypairJwkJson,
  keypairFingerprint,
  onRotateTls,
  plaintextConfirmHost,
  onConfirmPlaintextEnrollment,
  onCancelPlaintextEnrollment,
}: Readonly<DockerHostsCardViewProps>) {
  const [removeTarget, setRemoveTarget] = useState<AgentInventoryEntry | null>(null)
  const [editTarget, setEditTarget] = useState<AgentInventoryEntry | null>(null)
  const [keypairTarget, setKeypairTarget] = useState<AgentInventoryEntry | null>(null)
  const agentImageTag = getAgentImageTag()
  const channel = bucketHostsByAgentChannel(agents, agentImageTag)
  const showChannelNotice =
    agentImageTag !== DEFAULT_AGENT_IMAGE_TAG ||
    channel.mismatched.length > 0 ||
    channel.unreported.length > 0
  const outOfDateCount = agents.filter((agent) => agent.agentOutOfDate).length

  function handleRemoveConfirm() {
    if (removeTarget) {
      onRemove(removeTarget.id)
      setRemoveTarget(null)
    }
  }

  async function handleEditConfirm(hostId: number, name: string, agentUrl: string) {
    const refusal = await onUpdate(hostId, name, agentUrl)
    if (!refusal) setEditTarget((current) => (current?.id === hostId ? null : current))
    return refusal
  }

  return (
    <section className="flex flex-col gap-2 max-w-2xl px-4 pb-6" aria-labelledby="docker-hosts-heading">
      <div className="flex items-center justify-between">
        <h2 id="docker-hosts-heading" className="text-sm font-semibold">{DOCKER_HOSTS_HEADING}</h2>
        <Button requires="admin" size="sm" variant="outline" onClick={onOpenAdd}>
          <Plus size={14} />
          <span className="ml-1">{ADD_DOCKER_HOST_LABEL}</span>
        </Button>
      </div>

      {showChannelNotice && (
        <AgentChannelNotice
          expectedTag={agentImageTag}
          agentImage={getAgentImage()}
          mismatched={channel.mismatched}
          unreported={channel.unreported}
        />
      )}

      {outOfDateCount > 0 && (
        <Alert variant="warning" data-testid="agent-update-available-callout">
          <TriangleAlert />
          <AlertTitle>
            Agent update available on {outOfDateCount === 1 ? '1 host' : `${outOfDateCount} hosts`}
          </AlertTitle>
          <AlertDescription>{AGENT_UPDATE_AVAILABLE_MESSAGE}</AlertDescription>
        </Alert>
      )}

      {isError ? (
        <Alert variant="error">
          <TriangleAlert />
          <AlertTitle>Failed to load hosts</AlertTitle>
          <AlertDescription className="flex items-center gap-3">
            The host list could not be fetched. Check the server logs and try again.
            <Button size="sm" variant="outline" onClick={onRetry} aria-label="Retry loading hosts">
              <RefreshCw size={14} />
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : (
        <div className="bg-card rounded-lg border border-border">
          {isLoading && (
            <div className="p-4 flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />Loading hosts…</div>
          )}
          {!isLoading && agents.length === 0 && (
            <p className="p-4 text-xs text-muted-foreground">{NO_DOCKER_HOSTS_MESSAGE}</p>
          )}
          {!isLoading && agents.map((agent) => (
            <DockerHostRow
              key={agent.id}
              agent={agent}
              expectedImageTag={agentImageTag}
              isUpdating={updatingHostIds.has(agent.id)}
              isChecking={checkingHostIds.has(agent.id)}
              isRemoving={removingHostId === agent.id}
              isEnrolling={enrollingHostIds.has(agent.id)}
              feedback={feedbackByHost[agent.id]}
              needsZfsNode={zfsNodes !== null && agentNeedsZfsNode(agent, zfsNodes)}
              onUpdate={() => onUpdateAgent(agent.id)}
              onHealthCheck={() => onHealthCheck(agent.id)}
              onEdit={() => setEditTarget(agent)}
              onRemove={() => setRemoveTarget(agent)}
              onKeypair={() => setKeypairTarget(agent)}
              onRotateTls={() => onRotateTls(agent)}
              onFinishSetup={() => onFinishSetup(agent)}
            />
          ))}
        </div>
      )}

      {/* Not busy while verifying: the enrollment runs on the server and the host's row reports it, so closing loses nothing. */}
      <Dialog open={addDialog !== null} busy={isCreating} onOpenChange={(isOpen) => { if (!isOpen) onCloseAdd() }}>
        <DialogContent className="max-w-2xl">
          <DialogTitle>{ADD_DOCKER_HOST_LABEL}</DialogTitle>
          <DialogBody className="pt-1">
            {addDialog && (
              <AddHostWizard
                key={addDialog.key}
                resumeName={addDialog.resume?.name}
                isCreating={isCreating}
                isProvisioning={isProvisioning}
                provisionError={provisionError}
                pendingHost={pendingHost}
                onCreateHost={onCreateHost}
                onVerify={onVerify}
                onDiscard={onDiscard}
                onClose={onCloseAdd}
              />
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>

      <EditDialog
        open={editTarget !== null}
        host={editTarget}
        isUpdating={isUpdating}
        onConfirm={handleEditConfirm}
        onClose={() => setEditTarget(null)}
      />

      <RemoveDialog
        open={removeTarget !== null}
        hostName={removeTarget?.name ?? ''}
        isRemoving={removingHostId !== null}
        onConfirm={handleRemoveConfirm}
        onClose={() => setRemoveTarget(null)}
      />

      {/* One modal at a time: the question waits until the dialog the operator opened meanwhile is closed. */}
      <PlaintextEnrollDialog
        open={plaintextConfirmHost !== null && addDialog === null && editTarget === null && removeTarget === null && keypairTarget === null}
        hostName={plaintextConfirmHost?.name ?? ''}
        onConfirm={() => { if (plaintextConfirmHost) onConfirmPlaintextEnrollment(plaintextConfirmHost) }}
        onClose={onCancelPlaintextEnrollment}
      />

      <KeypairDialog
        open={keypairTarget !== null}
        host={keypairTarget}
        publicJwkJson={keypairJwkJson}
        fingerprint={keypairFingerprint}
        isLoading={keypairLoading}
        isRotating={keypairRotating}
        onView={onViewKeypair}
        onRotate={onRotateKeypair}
        onClose={() => setKeypairTarget(null)}
      />
    </section>
  )
}
