import { useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Controller, useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Pencil, Plus, Server, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, useFocusRefusedField } from '@/components/ui/field'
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
import {
  proxmoxConnectionFormSchema,
  storedSecretStillApplies,
  type ProxmoxConnectionFormOutput,
  type ProxmoxConnectionFormValues,
} from '@/data/proxmox/schemas'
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
  PROXMOX_LOAD_FAILED,
  PROXMOX_NO_CONNECTIONS,
  PROXMOX_SAVED_TOAST,
  PROXMOX_SAVE_FAILED,
  PROXMOX_SECRET_KEPT_HINT,
  PROXMOX_TEST_FAILED,
  proxmoxRefusedField,
  proxmoxRemoveQuestion,
  proxmoxSaveFailure,
  proxmoxTestMessage,
} from '@/lib/errors/proxmox-connection-copy'
import type { ProxmoxCollectorStateView, ProxmoxConnectionSummary } from '@/types/proxmox'

export interface ProxmoxConnectionForm extends ProxmoxConnectionFormOutput {
  id?: number
  name?: string
}

export interface ProxmoxSaveRefusal {
  message: string
  /** Set only when the message belongs under that field rather than in the red box. */
  field: ReturnType<typeof proxmoxRefusedField>
}

export interface ProxmoxConnectionsCardViewProps {
  connections: ProxmoxConnectionSummary[]
  isLoading: boolean
  /** The list has not loaded yet and the last try failed. */
  loadFailed: boolean
  states: ProxmoxStateMessage | null
  use12HourTime?: boolean
  onTest: (form: ProxmoxConnectionForm) => Promise<TestProxmoxConnectionResult>
  /** Resolves to the refusal to show in the form, or null once saved. */
  onSave: (form: ProxmoxConnectionForm) => Promise<ProxmoxSaveRefusal | null>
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
  loadFailed,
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
        {loadFailed ? (
          <p role="alert" className="p-4 text-sm text-destructive">{PROXMOX_LOAD_FAILED}</p>
        ) : isLoading ? (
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
  const form = useForm<ProxmoxConnectionFormValues, unknown, ProxmoxConnectionFormOutput>({
    mode: 'onTouched',
    resolver: zodResolver(proxmoxConnectionFormSchema(existing)),
    defaultValues: {
      address: existing?.address ?? '',
      port: String(existing?.port ?? 8006),
      tokenId: existing?.tokenId ?? '',
      tokenSecret: '',
      allowSelfSignedCerts: existing?.allowSelfSignedCerts ?? true,
    },
  })
  const { errors } = form.formState
  const [outcome, setOutcome] = useState<TestOutcome | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'test' | 'save' | null>(null)
  useFocusRefusedField(form, busy !== null)

  const resultRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { resultRef.current?.scrollIntoView({ block: 'nearest' }) }, [outcome, saveError])

  const [address, port, tokenId] = useWatch({ control: form.control, name: ['address', 'port', 'tokenId'] })
  const keepsStoredSecret = existing !== null &&
    storedSecretStillApplies(existing, { address: address.trim(), port: Number(port), tokenId: tokenId.trim() })

  function clearResults() {
    setOutcome(null)
    setSaveError(null)
  }

  const onSecretTargetChange = () => {
    clearResults()
    if (existing) void form.trigger('tokenSecret')
  }
  const onSecretChange = () => {
    clearResults()
    // A request for the secret can show before the field was ever left, and until then typing does not check it again.
    if (form.getFieldState('tokenSecret').invalid) void form.trigger('tokenSecret')
  }

  async function runTest(values: ProxmoxConnectionFormOutput) {
    try {
      const result = await onTest({ ...(existing ? { id: existing.id } : {}), ...values })
      const message = proxmoxTestMessage(result, values.address, values.port)
      const field = result.ok ? null : proxmoxRefusedField(result.code)
      if (field) {
        setOutcome(null)
        form.setError(field, { type: 'server', message })
      } else {
        setOutcome({ ok: result.ok, message, clusterName: result.ok ? result.clusterName : null })
      }
    } catch (err) {
      console.error('[proxmox] Test connection failed:', err)
      setOutcome({ ok: false, message: PROXMOX_TEST_FAILED, clusterName: null })
    }
  }

  async function save(values: ProxmoxConnectionFormOutput) {
    let name = outcome?.clusterName
    if (!name && existing !== null) {
      name = existing.address === values.address ? existing.name : values.address
    }
    const refusal = await onSave({ ...(existing ? { id: existing.id } : {}), ...values, ...(name ? { name } : {}) })
    if (refusal === null) onClose()
    else if (refusal.field) form.setError(refusal.field, { type: 'server', message: refusal.message })
    else setSaveError(refusal.message)
  }

  const press = (kind: 'test' | 'save') => form.handleSubmit(async (values) => {
    if (busy) return
    setBusy(kind)
    setSaveError(null)
    try {
      await (kind === 'test' ? runTest(values) : save(values))
    } finally {
      setBusy(null)
    }
  })

  return (
    <Dialog open={target !== null} busy={busy !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogTitle>{existing ? 'Edit Proxmox cluster' : 'Add Proxmox cluster'}</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void press('save')(event) }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            <Field id="proxmox-address" label={PROXMOX_FIELD_LABELS.address} error={errors.address?.message}>
              {(control) => (
                <Input {...control} disabled={busy !== null} autoComplete="off" placeholder="pve.lan"
                  {...form.register('address', { onChange: onSecretTargetChange })} />
              )}
            </Field>
            <Field id="proxmox-port" label={PROXMOX_FIELD_LABELS.port} error={errors.port?.message}>
              {(control) => (
                <Input {...control} inputMode="numeric" disabled={busy !== null}
                  {...form.register('port', { onChange: onSecretTargetChange })} />
              )}
            </Field>
            <Field id="proxmox-token-id" label={PROXMOX_FIELD_LABELS.tokenId} error={errors.tokenId?.message}>
              {(control) => (
                <Input {...control} disabled={busy !== null} autoComplete="off" placeholder="root@pam!homelab-manager"
                  {...form.register('tokenId', { onChange: onSecretTargetChange })} />
              )}
            </Field>
            <Field id="proxmox-token-secret" label={PROXMOX_FIELD_LABELS.tokenSecret} error={errors.tokenSecret?.message}
              hint={keepsStoredSecret ? PROXMOX_SECRET_KEPT_HINT : undefined}>
              {(control) => (
                <Input {...control} type="password" disabled={busy !== null} autoComplete="new-password"
                  {...form.register('tokenSecret', { onChange: onSecretChange })} />
              )}
            </Field>
            <div className="flex justify-between items-center">
              <Label>{PROXMOX_FIELD_LABELS.allowSelfSigned}</Label>
              <Controller
                control={form.control}
                name="allowSelfSignedCerts"
                render={({ field }) => (
                  <Switch aria-label={PROXMOX_FIELD_LABELS.allowSelfSigned} checked={field.value}
                    disabled={busy !== null} onCheckedChange={(checked) => { field.onChange(checked); clearResults() }} />
                )}
              />
            </div>
            {(outcome || saveError) && (
              <div ref={resultRef} className="flex flex-col gap-4">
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
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="neutral" onClick={onClose}>Cancel</Button>
            <Button type="button" variant="outline" onClick={() => { void press('test')() }}>
              {busy === 'test' && <Spinner className="size-4" />}
              Test connection
            </Button>
            <Button type="submit">
              {busy === 'save' && <Spinner className="size-4" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const CONNECTIONS_QUERY_KEY = ['proxmox-connections'] as const

export function ProxmoxConnectionsCard() {
  const { general: { use12HourTime } } = useGeneralSettings()
  const queryClient = useQueryClient()
  const { showToast } = useToast()
  const { data: connections = [], isLoading, failureReason } = useQuery({
    queryKey: CONNECTIONS_QUERY_KEY,
    queryFn: () => listProxmoxConnections(),
    // Only the first load goes on until it works. Saving waits for the reload after it, and would keep its dialog open that long.
    retry: (failures) => failures < 3 || queryClient.getQueryData(CONNECTIONS_QUERY_KEY) === undefined,
  })
  const { state } = useMuxQuery(proxmoxStateChannel, {
    queryKey: PROXMOX_STATE_QUERY_KEY,
    initial: null as ProxmoxStateMessage | null,
    fold: keepLatestProxmoxState,
  })

  const reloadConnections = () => queryClient.invalidateQueries({ queryKey: CONNECTIONS_QUERY_KEY })
  // A mutation waits for the promise its callback returns. While the server is down the reload retries for about
  // 7 seconds, and returning its promise would keep the failure message out of the dialog for that long.
  const reloadConnectionsInBackground = () => { void reloadConnections() }

  const saveMutation = useMutation({
    mutationFn: (form: ProxmoxConnectionForm): Promise<SaveProxmoxConnectionResult> => saveProxmoxConnection({ data: form }),
    onSuccess: reloadConnections,
    onError: reloadConnectionsInBackground,
  })
  const removeMutation = useMutation({
    mutationFn: (id: number) => removeProxmoxConnection({ data: { id } }),
    onSuccess: reloadConnections,
    onError: reloadConnectionsInBackground,
  })

  return (
    <ProxmoxConnectionsCardView
      connections={connections}
      isLoading={isLoading}
      loadFailed={isLoading && failureReason !== null}
      states={state}
      use12HourTime={use12HourTime}
      onTest={(form) => testProxmoxConnection({ data: form })}
      onSave={async (form) => {
        try {
          const result = await saveMutation.mutateAsync(form)
          if (!result.ok) return { message: proxmoxSaveFailure(result, form.address), field: proxmoxRefusedField(result.code) }
          showToast(PROXMOX_SAVED_TOAST, 'success')
          return null
        } catch (err) {
          console.error('[proxmox] Saving the connection failed:', err)
          return { message: PROXMOX_SAVE_FAILED, field: null }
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
