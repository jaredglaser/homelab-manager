import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Server, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import {
  PROXMOX_CERTIFICATE_REFUSED,
  PROXMOX_CLUSTERS_SECTION_ID,
  PROXMOX_TOKEN_REJECTED,
  proxmoxKeyUnreadable,
  unreachableMessage,
} from '@/components/proxmox/ProxmoxNotices'
import {
  listProxmoxConnections,
  removeProxmoxConnection,
  saveProxmoxConnection,
  testProxmoxConnection,
  type SaveProxmoxConnectionResult,
  type TestProxmoxConnectionResult,
} from '@/data/proxmox/functions'
import { isValidProxmoxToken, storedSecretStillApplies } from '@/data/proxmox/schemas'
import { removalFailureMessage } from '@/lib/errors/server-fn-error-copy'
import { useToast } from '@/hooks/toastAtom'
import { useGeneralSettings } from '@/hooks/useSettings'
import { useMuxQuery } from '@/lib/mux/use-mux-channel'
import {
  keepLatestProxmoxState,
  PROXMOX_STATE_QUERY_KEY,
  proxmoxStateChannel,
  type ProxmoxStateMessage,
} from '@/lib/channels/proxmox-state'
import {
  PROXMOX_ADMIN_ONLY,
  PROXMOX_COLLECTING,
  PROXMOX_FIELD_LABELS,
  PROXMOX_INVALID_PORT,
  PROXMOX_INVALID_TOKEN,
  PROXMOX_NO_CONNECTIONS,
  PROXMOX_SAVED_TOAST,
  PROXMOX_SAVE_FAILED,
  PROXMOX_SECRET_KEPT_HINT,
  PROXMOX_SECRET_REQUIRED,
  PROXMOX_TEST_FAILED,
  proxmoxAddressError,
  proxmoxRemoveQuestion,
  proxmoxSaveFailure,
  proxmoxTestMessage,
  proxmoxTokenIdError,
} from '@/lib/errors/proxmox-connection-copy'
import type { ProxmoxCollectorStateView, ProxmoxConnectionSummary } from '@/types/proxmox'

export interface ProxmoxConnectionForm {
  id?: number
  name?: string
  address: string
  port: number
  tokenId: string
  tokenSecret: string
  allowSelfSignedCerts: boolean
}

export interface ProxmoxConnectionsCardViewProps {
  connections: ProxmoxConnectionSummary[]
  isLoading: boolean
  states: ProxmoxStateMessage | null
  use12HourTime?: boolean
  onTest: (form: ProxmoxConnectionForm) => Promise<TestProxmoxConnectionResult>
  /** Resolves to an error message to show in the form, or null once saved. */
  onSave: (form: ProxmoxConnectionForm) => Promise<string | null>
  /** Resolves to an error message to show in the Remove dialog, or null once removed. */
  onRemove: (connection: ProxmoxConnectionSummary) => Promise<string | null>
}

/** The worker's own state for a connection, which can differ from what Test connection saw from the web server. */
export function proxmoxConnectionStatus(state: ProxmoxCollectorStateView | undefined, use12HourTime: boolean): string | null {
  if (!state) return null
  switch (state.state) {
    case 'collecting':
      return PROXMOX_COLLECTING
    case 'unreachable':
      return unreachableMessage(state, use12HourTime, false)
    case 'token_rejected':
      return PROXMOX_TOKEN_REJECTED
    case 'certificate_refused':
      return PROXMOX_CERTIFICATE_REFUSED
    case 'key_unreadable':
      return proxmoxKeyUnreadable(state)
  }
}

export const PROXMOX_CLUSTERS_HEADING = 'Proxmox clusters'

type FormDialogTarget = { mode: 'add' } | { mode: 'edit'; connection: ProxmoxConnectionSummary }

export function ProxmoxConnectionsCardView({
  connections,
  isLoading,
  states,
  use12HourTime = false,
  onTest,
  onSave,
  onRemove,
}: Readonly<ProxmoxConnectionsCardViewProps>) {
  const [formTarget, setFormTarget] = useState<FormDialogTarget | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ProxmoxConnectionSummary | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const stateById = new Map((states?.connections ?? []).map((s) => [s.connectionId, s]))

  function closeRemoveDialog() {
    setRemoveTarget(null)
    setRemoveError(null)
  }

  async function confirmRemove() {
    if (!removeTarget || removing) return
    setRemoving(true)
    setRemoveError(null)
    try {
      const failure = await onRemove(removeTarget)
      if (failure === null) closeRemoveDialog()
      else setRemoveError(failure)
    } finally {
      setRemoving(false)
    }
  }

  return (
    <section id={PROXMOX_CLUSTERS_SECTION_ID} className="flex flex-col gap-2 max-w-2xl px-4 pb-6 scroll-mt-20" aria-labelledby="proxmox-clusters-heading">
      <div className="flex items-center justify-between">
        <h2 id="proxmox-clusters-heading" className="text-sm font-semibold">{PROXMOX_CLUSTERS_HEADING}</h2>
        {!isLoading && connections.length === 0 && (
          <Button requires="admin" deniedReason={PROXMOX_ADMIN_ONLY} size="sm" variant="outline" onClick={() => setFormTarget({ mode: 'add' })}>
            <Plus size={14} />
            <span className="ml-1">Add cluster</span>
          </Button>
        )}
      </div>
      <div className="bg-card rounded-lg border border-border">
        {isLoading ? (
          <div className="flex items-center gap-2 p-4">
            <Spinner className="size-4" />
          </div>
        ) : connections.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">{PROXMOX_NO_CONNECTIONS}</p>
        ) : (
          <div>
            {connections.map((connection) => {
              const status = proxmoxConnectionStatus(stateById.get(String(connection.id)), use12HourTime)
              return (
                <div key={connection.id} className="flex items-center gap-3 px-4 py-3 border-b border-border last:border-0">
                  <Server size={16} className="text-muted-foreground shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold truncate">{connection.name}</p>
                    <span className="text-xs font-mono text-muted-foreground block truncate">
                      {connection.address}:{connection.port} · {connection.tokenId}
                    </span>
                    {status && <span className="text-xs text-muted-foreground block">{status}</span>}
                  </div>
                  <Button
                    requires="admin"
                    deniedReason={PROXMOX_ADMIN_ONLY}
                    tooltip="Edit"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Edit ${connection.name}`}
                    onClick={() => setFormTarget({ mode: 'edit', connection })}
                  >
                    <Pencil size={14} />
                  </Button>
                  <Button
                    requires="admin"
                    deniedReason={PROXMOX_ADMIN_ONLY}
                    tooltip="Remove"
                    variant="ghost"
                    size="icon-sm"
                    className="text-destructive"
                    aria-label={`Remove ${connection.name}`}
                    onClick={() => setRemoveTarget(connection)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <ProxmoxConnectionDialog
        key={formTarget?.mode === 'edit' ? `edit-${formTarget.connection.id}` : (formTarget?.mode ?? 'closed')}
        target={formTarget}
        onTest={onTest}
        onSave={onSave}
        onClose={() => setFormTarget(null)}
      />

      <ConfirmDialog
        open={removeTarget !== null}
        title="Remove Proxmox cluster"
        description={proxmoxRemoveQuestion(removeTarget?.name ?? '')}
        error={removeError}
        confirmLabel="Remove"
        busy={removing}
        onConfirm={() => { void confirmRemove() }}
        onClose={closeRemoveDialog}
      />
    </section>
  )
}

interface ProxmoxConnectionDialogProps {
  target: FormDialogTarget | null
  onTest: ProxmoxConnectionsCardViewProps['onTest']
  onSave: ProxmoxConnectionsCardViewProps['onSave']
  onClose: () => void
}

interface TestOutcome {
  ok: boolean
  message: string
  /** Proxmox's own name for what was reached, used as the connection's name when it is saved. */
  clusterName: string | null
}

function ProxmoxConnectionDialog({ target, onTest, onSave, onClose }: Readonly<ProxmoxConnectionDialogProps>) {
  const existing = target?.mode === 'edit' ? target.connection : null
  const [address, setAddress] = useState(existing?.address ?? '')
  const [port, setPort] = useState(String(existing?.port ?? 8006))
  const [tokenId, setTokenId] = useState(existing?.tokenId ?? '')
  const [tokenSecret, setTokenSecret] = useState('')
  const [allowSelfSigned, setAllowSelfSigned] = useState(existing?.allowSelfSignedCerts ?? true)
  const [outcome, setOutcome] = useState<TestOutcome | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)

  const trimmedAddress = address.trim()
  const portNumber = /^\d+$/.test(port) ? Number(port) : Number.NaN
  const addressError = proxmoxAddressError(trimmedAddress)
  const portError = port !== '' && !(portNumber >= 1 && portNumber <= 65535) ? PROXMOX_INVALID_PORT : null
  const tokenIdError = proxmoxTokenIdError(tokenId)
  const keepsStoredSecret = existing !== null &&
    storedSecretStillApplies(existing, { address: trimmedAddress, port: portNumber, tokenId })
  let secretError: string | null = null
  if (tokenSecret !== '' && !isValidProxmoxToken(tokenSecret)) secretError = PROXMOX_INVALID_TOKEN
  else if (tokenSecret === '' && existing !== null && !keepsStoredSecret) secretError = PROXMOX_SECRET_REQUIRED
  const complete = trimmedAddress !== '' && port !== '' && tokenId !== '' && (keepsStoredSecret || tokenSecret !== '')
  const valid = complete && !addressError && !portError && !tokenIdError && !secretError

  const form = (): ProxmoxConnectionForm => ({
    ...(existing ? { id: existing.id } : {}),
    address: trimmedAddress,
    port: portNumber,
    tokenId,
    tokenSecret,
    allowSelfSignedCerts: allowSelfSigned,
  })

  const edited = <T,>(set: (value: T) => void) => (value: T) => {
    set(value)
    setOutcome(null)
    setSaveError(null)
  }

  async function runTest() {
    if (!valid || busy) return
    setBusy('test')
    setSaveError(null)
    try {
      const result = await onTest(form())
      setOutcome({
        ok: result.ok,
        message: proxmoxTestMessage(result, trimmedAddress, portNumber),
        clusterName: result.ok ? result.clusterName : null,
      })
    } catch (err) {
      console.error('[proxmox] Test connection failed:', err)
      setOutcome({ ok: false, message: PROXMOX_TEST_FAILED, clusterName: null })
    } finally {
      setBusy(null)
    }
  }

  async function submit() {
    if (!valid || busy) return
    setBusy('save')
    try {
      let name = outcome?.clusterName
      if (!name && existing !== null) {
        name = existing.address === trimmedAddress && existing.port === portNumber ? existing.name : trimmedAddress
      }
      const error = await onSave({ ...form(), ...(name ? { name } : {}) })
      if (error === null) onClose()
      else setSaveError(error)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={target !== null} busy={busy !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogTitle>{existing ? 'Edit Proxmox cluster' : 'Add Proxmox cluster'}</DialogTitle>
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            <Field id="proxmox-address" label={PROXMOX_FIELD_LABELS.address} error={addressError}>
              <Input id="proxmox-address" value={address} disabled={busy !== null} autoComplete="off" placeholder="pve.lan"
                onChange={(e) => edited(setAddress)(e.target.value)} aria-invalid={addressError !== null || undefined} />
            </Field>
            <Field id="proxmox-port" label={PROXMOX_FIELD_LABELS.port} error={portError}>
              <Input id="proxmox-port" value={port} inputMode="numeric" disabled={busy !== null}
                onChange={(e) => edited(setPort)(e.target.value.trim())} aria-invalid={portError !== null || undefined} />
            </Field>
            <Field id="proxmox-token-id" label={PROXMOX_FIELD_LABELS.tokenId} error={tokenIdError}>
              <Input id="proxmox-token-id" value={tokenId} disabled={busy !== null} autoComplete="off" placeholder="root@pam!homelab-manager"
                onChange={(e) => edited(setTokenId)(e.target.value.trim())} aria-invalid={tokenIdError !== null || undefined} />
            </Field>
            <Field id="proxmox-token-secret" label={PROXMOX_FIELD_LABELS.tokenSecret} error={secretError}
              hint={keepsStoredSecret ? PROXMOX_SECRET_KEPT_HINT : null}>
              <Input id="proxmox-token-secret" type="password" value={tokenSecret} disabled={busy !== null} autoComplete="new-password"
                onChange={(e) => edited(setTokenSecret)(e.target.value.trim())} aria-invalid={secretError !== null || undefined} />
            </Field>
            <div className="flex justify-between items-center">
              <Label>{PROXMOX_FIELD_LABELS.allowSelfSigned}</Label>
              <Switch aria-label={PROXMOX_FIELD_LABELS.allowSelfSigned} checked={allowSelfSigned}
                disabled={busy !== null} onCheckedChange={(checked) => edited(setAllowSelfSigned)(checked)} />
            </div>
            {outcome && (
              <Alert variant={outcome.ok ? 'success' : 'error'}>
                <AlertDescription>{outcome.message}</AlertDescription>
              </Alert>
            )}
            {saveError && (
              <Alert variant="error">
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="neutral" onClick={onClose}>Cancel</Button>
            <Button type="button" variant="outline" disabled={!valid} onClick={() => { void runTest() }}>
              {busy === 'test' && <Spinner className="size-4" />}
              Test connection
            </Button>
            <Button type="submit" disabled={!valid}>
              {busy === 'save' && <Spinner className="size-4" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Field({ id, label, error, hint = null, children }: Readonly<{
  id: string
  label: string
  error: string | null
  hint?: string | null
  children: ReactNode
}>) {
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  )
}

const CONNECTIONS_QUERY_KEY = ['proxmox-connections'] as const

export function ProxmoxConnectionsCard() {
  const { general: { use12HourTime } } = useGeneralSettings()
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const { data: connections = [], isLoading } = useQuery({
    queryKey: CONNECTIONS_QUERY_KEY,
    queryFn: () => listProxmoxConnections(),
  })
  const { state } = useMuxQuery(proxmoxStateChannel, {
    queryKey: PROXMOX_STATE_QUERY_KEY,
    initial: null as ProxmoxStateMessage | null,
    fold: keepLatestProxmoxState,
  })

  const saveMutation = useMutation({
    mutationFn: (form: ProxmoxConnectionForm): Promise<SaveProxmoxConnectionResult> => saveProxmoxConnection({ data: form }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY }),
  })
  const removeMutation = useMutation({
    mutationFn: (id: number) => removeProxmoxConnection({ data: { id } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY }),
  })

  return (
    <ProxmoxConnectionsCardView
      connections={connections}
      isLoading={isLoading}
      states={state}
      use12HourTime={use12HourTime}
      onTest={(form) => testProxmoxConnection({ data: form })}
      onSave={async (form) => {
        try {
          const result = await saveMutation.mutateAsync(form)
          if (!result.ok) return proxmoxSaveFailure(result, form.address)
          showToast(PROXMOX_SAVED_TOAST, 'success')
          return null
        } catch (err) {
          console.error('[proxmox] Saving the connection failed:', err)
          return PROXMOX_SAVE_FAILED
        }
      }}
      onRemove={async (connection) => {
        try {
          await removeMutation.mutateAsync(connection.id)
          return null
        } catch (err) {
          return removalFailureMessage(err, connection.name)
        }
      }}
    />
  )
}
