import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { HardDrive, KeyRound, Plus, RefreshCw, ScrollText, Trash2 } from 'lucide-react'
import { getZfsNodeSetupScript, removeZfsNode, verifyZfsNode, type VerifyZfsNodeResult } from '@/data/zfs/functions'
import { ZFS_NODES_QUERY_KEY, useZfsNodeNoticeFormatter, useZfsNodes } from '@/hooks/useZfsNodes'
import { useToast } from '@/hooks/toastAtom'
import { removalFailureMessage, serverFnErrorMessage } from '@/lib/errors/server-fn-error-copy'
import { connectedMessage, showsLastData, type ZfsNodeState, type ZfsNodeSummary } from '@/lib/zfs/node-state'
import { buildRemovalCommands } from '@/lib/zfs/node-setup-script'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { CodeBlock } from '@/components/shared/CodeBlock'
import { CommandText } from '@/components/shared/CommandText'
import { AddZfsNodeDialog, SETUP_SCRIPT_DIALOG_CLASS, SetupScript, ZFS_NODE_CHECK_FAILED_MESSAGE, ZFS_NODE_REMOVED_MESSAGE, zfsProbeFailureMessage } from '@/components/zfs-nodes/AddZfsNodeDialog'

const STATE_BADGE: Record<ZfsNodeState, { label: string; variant: 'success' | 'destructive' | 'warning' | 'outline' }> = {
  ok: { label: 'Connected', variant: 'success' },
  pending: { label: 'Not confirmed', variant: 'outline' },
  unreachable: { label: 'Unreachable', variant: 'warning' },
  host_key_changed: { label: 'Host key changed', variant: 'destructive' },
  key_refused: { label: 'Key refused', variant: 'destructive' },
  influxdb_missing: { label: 'zpool_influxdb missing', variant: 'warning' },
  timeout: { label: 'Not answering', variant: 'warning' },
  error: { label: 'Read failed', variant: 'destructive' },
  key_unreadable: { label: 'Key unreadable', variant: 'destructive' },
  no_ed25519_key: { label: 'No ed25519 host key', variant: 'destructive' },
  openzfs_too_old: { label: 'OpenZFS too old', variant: 'destructive' },
}

export const ZFS_NODE_SCRIPT_FAILED_MESSAGE = "Couldn't load the setup script. Reload the page and try again."
export const ZFS_NODES_LOAD_FAILED_MESSAGE = 'The ZFS node list could not be fetched. Check the server logs and reload the page.'
export const ZFS_NODES_REFRESH_FAILED_MESSAGE = "Couldn't refresh the ZFS node list, so it may be out of date. It refreshes again once the server answers."

/** A Check result holds only while the node keeps the state and last read the list showed right after the check's own refetch. */
interface CheckFeedback {
  result: VerifyZfsNodeResult
  seen: Pick<ZfsNodeSummary, 'state' | 'lastSuccessAt'> | null
}

function outlived(entry: CheckFeedback, node: ZfsNodeSummary | undefined): boolean {
  if (!node) return true
  return entry.seen !== null && (node.state !== entry.seen.state || node.lastSuccessAt !== entry.seen.lastSuccessAt)
}

const REMOVAL_COMMANDS = buildRemovalCommands()

export function removeZfsNodeMessage(name: string): string {
  return `Remove ${name}? Collection stops at once and its stored history is kept. To remove the app's access from the node as well, run these commands there as root after the removal:`
}

export function zfsNodeRemovedMessage(name: string): string {
  return `${name} was removed. To remove the app's access from the node as well, run these commands there as root:`
}

/** A failure reads as the row's notice would, so it can stand in its place and still name the time of the last data. */
function checkResultText(node: ZfsNodeSummary, result: VerifyZfsNodeResult, formatNotice: (node: ZfsNodeSummary) => string | null): string | null {
  if (result.ok) return connectedMessage(node.name, result.pools)
  const { failure } = result
  if (failure === 'not_found' || failure === 'not_confirmed') return zfsProbeFailureMessage(node, failure, 'hosts-row')
  return formatNotice({ ...node, state: failure, lastSuccessAt: showsLastData(node) ? node.lastSuccessAt : null })
}

function NodeRow({
  node,
  notice,
  feedback,
  checking,
  onConfirmKey,
  onShowScript,
  onCheck,
  onRemove,
}: {
  node: ZfsNodeSummary
  notice: string | null
  feedback: string | null
  checking: boolean
  onConfirmKey: () => void
  onShowScript: () => void
  onCheck: () => void
  onRemove: () => void
}) {
  const badge = STATE_BADGE[node.state]
  return (
    <div className="px-4 py-3 border-b border-border last:border-0" data-testid={`zfs-node-row-${node.name}`}>
      <div className="flex flex-wrap items-center gap-3">
        <HardDrive size={16} className="text-muted-foreground shrink-0" aria-hidden />
        <div className="flex-1 min-w-48">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-sm font-semibold truncate">{node.name}</p>
            <Badge variant={badge.variant} className="text-[10px]">{badge.label}</Badge>
          </div>
          <span className="text-xs font-mono text-muted-foreground block truncate">{node.address.includes(':') ? `[${node.address}]` : node.address}:{node.port}</span>
          {node.hostKeyFingerprint && (
            <span className="text-[11px] font-mono text-muted-foreground block truncate" title="Confirmed host key">{node.hostKeyFingerprint}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 min-w-0 ml-auto">
          {(node.state === 'host_key_changed' || node.state === 'pending') && (
            <Button requires="admin" size="sm" variant="outline" onClick={onConfirmKey} aria-label={`Confirm host key of ${node.name}`}>
              <KeyRound size={14} />
              <span className="ml-1">{node.state === 'pending' ? 'Confirm key' : 'Confirm new key'}</span>
            </Button>
          )}
          <div className="flex items-center gap-2">
            <Button requires="admin" size="sm" variant="outline" onClick={onShowScript} aria-label={`Show setup script for ${node.name}`}>
              <ScrollText size={14} />
              <span className="ml-1">Setup script</span>
            </Button>
            {node.hostKeyFingerprint && (
              <Button requires="write" size="sm" variant="outline" onClick={onCheck} disabled={checking} aria-label={`Check ${node.name} again`}>
                {checking ? <Spinner className="size-3.5" /> : <RefreshCw size={14} />}
                <span className="ml-1">Check</span>
              </Button>
            )}
            <Button requires="admin" size="sm" variant="ghost" className="text-destructive" onClick={onRemove} aria-label={`Remove ${node.name}`}>
              <Trash2 size={14} />
            </Button>
          </div>
        </div>
      </div>
      {notice && <p className="text-xs text-muted-foreground mt-1.5 break-words" data-testid={`zfs-node-notice-${node.name}`}><CommandText text={notice} /></p>}
      {feedback && <p role="status" aria-live="polite" className="text-xs text-muted-foreground mt-1.5 wrap-anywhere"><CommandText text={feedback} /></p>}
    </div>
  )
}

function SetupScriptBody({ node }: { node: ZfsNodeSummary }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['zfs-node-setup-script', node.id],
    queryFn: () => getZfsNodeSetupScript({ data: { id: node.id } }),
  })
  return (
    <DialogBody className="pt-1">
      {isLoading && <Spinner className="size-4" />}
      {isError && <p role="alert" className="text-sm text-destructive">{ZFS_NODE_SCRIPT_FAILED_MESSAGE}</p>}
      {data && <SetupScript name={node.name} script={data.setupScript} />}
      {data === null && <p role="alert" className="text-sm text-destructive">{ZFS_NODE_REMOVED_MESSAGE}</p>}
    </DialogBody>
  )
}

function SetupScriptDialog({ node, onClose }: { node: ZfsNodeSummary | null; onClose: () => void }) {
  return (
    <Dialog open={node !== null} busy={false} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogContent className={SETUP_SCRIPT_DIALOG_CLASS}>
        <DialogTitle>Setup script for {node?.name}</DialogTitle>
        {node && <SetupScriptBody node={node} />}
        <DialogFooter>
          <Button variant="neutral" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RemoveNodeDialog({ node, error, removing, removed, onConfirm, onClose }: { node: ZfsNodeSummary | null; error: string | null; removing: boolean; removed: boolean; onConfirm: () => void; onClose: () => void }) {
  return (
    <ConfirmDialog
      open={node !== null}
      title="Remove ZFS node"
      description={node ? (removed ? zfsNodeRemovedMessage : removeZfsNodeMessage)(node.name) : ''}
      error={error}
      confirmLabel="Remove"
      busy={removing}
      done={removed}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      <CodeBlock title="Removal commands" copyLabel="removal commands" text={REMOVAL_COMMANDS} testId="zfs-removal-commands" />
    </ConfirmDialog>
  )
}

export default function ZfsNodesCard() {
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const { data, isLoading, isError, dataUpdatedAt } = useZfsNodes()
  const nodes = data ?? []
  const formatNotice = useZfsNodeNoticeFormatter('hosts-row')
  const [adding, setAdding] = useState(false)
  const [confirming, setConfirming] = useState<ZfsNodeSummary | null>(null)
  const [scriptFor, setScriptFor] = useState<ZfsNodeSummary | null>(null)
  const [removing, setRemoving] = useState<ZfsNodeSummary | null>(null)
  const [removed, setRemoved] = useState(false)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<number, CheckFeedback>>({})
  const staleFeedback = Object.keys(feedback).map(Number).filter((id) => outlived(feedback[id], nodes.find((node) => node.id === id)))
  if (data && staleFeedback.length > 0) {
    setFeedback((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => !staleFeedback.includes(Number(id)))))
  }

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ZFS_NODES_QUERY_KEY })

  const check = useMutation({
    mutationFn: (node: ZfsNodeSummary) => verifyZfsNode({ data: { id: node.id } }),
    onSuccess: (result, node) => {
      const entry: CheckFeedback = { result, seen: null }
      setFeedback((prev) => ({ ...prev, [node.id]: entry }))
      void queryClient.refetchQueries({ queryKey: ZFS_NODES_QUERY_KEY }).then(() => {
        const listed = queryClient.getQueryData<ZfsNodeSummary[]>(ZFS_NODES_QUERY_KEY)?.find((candidate) => candidate.id === node.id)
        setFeedback((prev) => {
          if (prev[node.id] !== entry || !listed) return prev
          return { ...prev, [node.id]: { result, seen: { state: listed.state, lastSuccessAt: listed.lastSuccessAt } } }
        })
      })
    },
    onError: (err) => showToast(serverFnErrorMessage(err, ZFS_NODE_CHECK_FAILED_MESSAGE), 'error'),
  })

  const remove = useMutation({
    mutationFn: (node: ZfsNodeSummary) => removeZfsNode({ data: { id: node.id } }),
    onSuccess: () => {
      setRemoved(true)
      refresh()
    },
    onMutate: () => setRemoveError(null),
    onError: (err, node) => setRemoveError(removalFailureMessage(err, node.name)),
  })

  return (
    <section className="flex flex-col gap-2 max-w-2xl px-4 pb-6" aria-labelledby="zfs-nodes-heading">
      <div className="flex items-center justify-between">
        <h2 id="zfs-nodes-heading" className="text-sm font-semibold">ZFS nodes</h2>
        <Button requires="admin" size="sm" variant="outline" onClick={() => setAdding(true)}>
          <Plus size={14} />
          <span className="ml-1">Add ZFS node</span>
        </Button>
      </div>
      <div className="bg-card rounded-lg border border-border">
        {isLoading && (
          <div className="p-4 flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />Loading ZFS nodes…</div>
        )}
        {isError && <p role="alert" className="p-4 text-sm text-destructive">{data ? ZFS_NODES_REFRESH_FAILED_MESSAGE : ZFS_NODES_LOAD_FAILED_MESSAGE}</p>}
        {!isLoading && !isError && nodes.length === 0 && (
          <p className="p-4 text-xs text-muted-foreground">No ZFS nodes yet. Add one to read its pools over SSH.</p>
        )}
        {nodes.map((node) => {
          const checked = node.id in feedback ? feedback[node.id].result : null
          return (
            <NodeRow
              key={node.id}
              node={node}
              notice={checked && !checked.ok ? null : formatNotice(node)}
              feedback={checked ? checkResultText(node, checked, formatNotice) : null}
              checking={check.isPending && check.variables?.id === node.id}
              onConfirmKey={() => setConfirming(node)}
              onShowScript={() => setScriptFor(node)}
              onCheck={() => check.mutate(node)}
              onRemove={() => setRemoving(node)}
            />
          )
        })}
      </div>
      <AddZfsNodeDialog
        open={adding || confirming !== null}
        nodes={nodes}
        nodesUpdatedAt={dataUpdatedAt}
        resumeNode={confirming}
        onChanged={refresh}
        onClose={() => {
          setAdding(false)
          setConfirming(null)
          refresh()
        }}
      />
      <SetupScriptDialog node={scriptFor} onClose={() => setScriptFor(null)} />
      <RemoveNodeDialog
        node={removing}
        error={removeError}
        removing={remove.isPending}
        removed={removed}
        onConfirm={() => removing && remove.mutate(removing)}
        onClose={() => {
          setRemoving(null)
          setRemoved(false)
          setRemoveError(null)
        }}
      />
    </section>
  )
}
