import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { useState } from 'react'
import { Plus, RefreshCw, TriangleAlert } from 'lucide-react'

import type { AgentInventoryEntry, AgentRowFeedback } from '@/lib/hosts/agent-inventory'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import { DEFAULT_AGENT_IMAGE_TAG, getAgentImage, getAgentImageTag, isOlderAgentVersion } from '@/lib/hosts/host-utils'
import { nameList } from '@/lib/utils/name-list'
import { agentNeedsZfsNode, type ZfsNodeSummary } from '@/lib/zfs/node-state'
import DockerHostRow, { AGENT_UPDATE_BADGE } from '@/components/hosts/DockerHostRow'
import { KeypairDialog } from '@/components/hosts/KeypairDialog'
import { RemoveDialog, EditDialog, PlaintextEnrollDialog } from '@/components/hosts/HostDialogs'
import AddHostWizard, { type PendingHostState } from '@/components/hosts/AddHostWizard'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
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
  feedbackByHost: Partial<Record<number, AgentRowFeedback>>
  /** null until the ZFS node list has loaded, so no agent is told to add a node it may already have. */
  zfsNodes: readonly Pick<ZfsNodeSummary, 'name' | 'address'>[] | null
  /** The app's stacks last seen running on the host, or null when that is not known. */
  runningStacksOn: (hostName: string) => string[] | null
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
  /** Resolves to an error message to show in the Remove dialog, or null once removed. */
  onRemove: (host: { id: number; name: string }) => Promise<string | null>
  removingHostId: number | null
  onUpdate: (hostId: number, name: string, agentUrl: string) => Promise<ServerFailureCopy | null>
  isUpdating: boolean
  onHealthCheck: (hostId: number) => void
  checkingHostIds: ReadonlySet<number>
  onViewKeypair: (hostId: number) => void
  keypairLoading: boolean
  onRotateKeypair: (hostId: number) => void
  keypairRotating: boolean
  keypairJwkJson: string | null
  /** Absent when the host has no pinned certificate to fingerprint. */
  keypairFingerprint?: string | null
  onRotateTls: (host: AgentInventoryEntry) => void
  plaintextConfirmHost: { id: number; name: string } | null
  onConfirmPlaintextEnrollment: (host: { id: number; name: string }) => void
  onCancelPlaintextEnrollment: (host: { id: number; name: string }) => void
}

function AgentChannelNotice({ tag, image }: { tag: string; image: string }) {
  return (
    <Alert variant="info">
      <AlertTitle className="line-clamp-none">Agents pinned to the {tag} channel</AlertTitle>
      <AlertDescription>
        This dashboard is a <code className="font-mono">{tag}</code> build, so hosts you add here
        are enrolled on <code className="font-mono">{image}</code>.
      </AlertDescription>
    </Alert>
  )
}

const MAX_NAMED_HOSTS = 3

export function olderAgentsMessage(hostNames: string[]): string {
  if (hostNames.length > MAX_NAMED_HOSTS) return `${hostNames.length} hosts run an older agent. Press Update agent on each row marked "${AGENT_UPDATE_BADGE}".`
  return hostNames.length === 1
    ? `${hostNames[0]} runs an older agent. Press Update agent on its row.`
    : `${nameList(hostNames)} run an older agent. Press Update agent on their rows.`
}

export function otherAgentsMessage(hostNames: string[]): string {
  return hostNames.length === 1
    ? `${hostNames[0]} runs another agent version than the app. Press Update agent on its row to change it.`
    : `${nameList(hostNames)} run another agent version than the app. Press Update agent on their rows to change it.`
}

function AgentVersionNotice({ agents, appImageTag }: { agents: AgentInventoryEntry[]; appImageTag: string }) {
  // Update agent fails on a host that is not online.
  const updatable = agents.filter(({ agentOutOfDate, status }) => agentOutOfDate && status === 'online')
  const [older, other] = [true, false].map((isOlder) =>
    updatable.filter((agent) => isOlderAgentVersion(agent.version, appImageTag) === isOlder).map(({ name }) => name))
  if (older.length === 0 && other.length === 0) return null
  return (
    <Alert variant="warning" data-testid="agent-version-notice">
      <TriangleAlert />
      <AlertDescription>
        {older.length > 0 && <p>{olderAgentsMessage(older)}</p>}
        {other.length > 0 && <p>{otherAgentsMessage(other)}</p>}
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
  zfsNodes,
  runningStacksOn,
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
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [editTarget, setEditTarget] = useState<AgentInventoryEntry | null>(null)
  const [keypairTarget, setKeypairTarget] = useState<AgentInventoryEntry | null>(null)
  const agentImageTag = getAgentImageTag()

  function closeRemoveDialog() {
    setRemoveTarget(null)
    setRemoveError(null)
  }

  async function handleRemoveConfirm() {
    if (!removeTarget) return
    setRemoveError(null)
    const failure = await onRemove(removeTarget)
    if (failure === null) closeRemoveDialog()
    else setRemoveError(failure)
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

      {agentImageTag !== DEFAULT_AGENT_IMAGE_TAG && <AgentChannelNotice tag={agentImageTag} image={getAgentImage()} />}

      <AgentVersionNotice agents={agents} appImageTag={agentImageTag} />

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
              appImageTag={agentImageTag}
              isUpdating={updatingHostIds.has(agent.id)}
              isChecking={checkingHostIds.has(agent.id)}
              isRemoving={removingHostId === agent.id}
              isEnrolling={enrollingHostIds.has(agent.id)}
              feedback={feedbackByHost[agent.id]}
              failuresInDialog={pendingHost?.id === agent.id}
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
              onClose={onCloseAdd}
            />
          )}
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
        isOnline={removeTarget?.status === 'online'}
        runningStacks={removeTarget ? runningStacksOn(removeTarget.name) : []}
        error={removeError}
        isRemoving={removingHostId !== null}
        onConfirm={() => { void handleRemoveConfirm() }}
        onClose={closeRemoveDialog}
      />

      <PlaintextEnrollDialog
        host={plaintextConfirmHost}
        onConfirm={onConfirmPlaintextEnrollment}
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
