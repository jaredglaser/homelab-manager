import { Fragment, useEffect, useLayoutEffect, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Button } from '@/components/ui/button'
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog'
import { useModalBusy } from '@/components/ui/modal-busy'
import { Field, useFocusRefusedField } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Stepper } from '@/components/ui/stepper'
import { CodeBlock } from '@/components/shared/CodeBlock'
import { CommandText } from '@/components/shared/CommandText'
import {
  confirmZfsNodeHostKey,
  createZfsNode,
  scanZfsNodeHostKey,
  type ScanZfsNodeResult,
  type VerifyZfsNodeResult,
} from '@/data/zfs/functions'
import { zfsNodeFormSchema, type ZfsNodeFormOutput, type ZfsNodeFormValues } from '@/data/zfs/schemas'
import { serverFailureCopy, serverFnErrorMessage } from '@/lib/errors/server-fn-error-copy'
import {
  connectedMessage,
  hostKeyConfirmPrompt,
  hostKeyWhereToFind,
  setupScriptIntro,
  zfsNodeNotice,
  type ZfsNodeFailure,
  type ZfsNodeSummary,
  type ZfsNoticePlace,
} from '@/lib/zfs/node-state'

export const ZFS_NODE_NAME_TAKEN_MESSAGE = 'A ZFS node with this name already exists. Pick another name.'
export const ZFS_NODE_REMOVED_MESSAGE = 'This node was removed. Close this window and add it again.'
export const ZFS_NODE_ADD_FAILED_MESSAGE = "Couldn't add the node. Reload the page and try again."
export const ZFS_NODE_CHECK_FAILED_MESSAGE = "Couldn't check the node. Reload the page and try again."

export function zfsProbeFailureMessage(node: Pick<ZfsNodeSummary, 'name' | 'port'>, failure: ZfsNodeFailure | 'not_found' | 'not_confirmed', place: ZfsNoticePlace): string {
  if (failure === 'not_found') return ZFS_NODE_REMOVED_MESSAGE
  const state = failure === 'not_confirmed' ? 'pending' : failure
  return zfsNodeNotice({ name: node.name, port: node.port, state, lastSuccessAt: null }, () => '', place) ?? ''
}

const ZFS_NODE_FORM_DEFAULTS: ZfsNodeFormValues = { name: '', address: '', port: '22', allowedFrom: '' }

const ZFS_NODE_FIELD_LABELS: Readonly<Record<keyof ZfsNodeFormValues, string>> = {
  name: 'Name',
  address: 'Address',
  port: 'SSH port',
  allowedFrom: 'Worker address',
}

function isFormField(field: string): field is keyof ZfsNodeFormValues {
  return Object.hasOwn(ZFS_NODE_FIELD_LABELS, field)
}

const ADD_ZFS_NODE_STEPS = ['Node', 'Setup script', 'Connect'] as const
const STEP_INDEX = { form: 0, script: 1, verify: 2 } as const satisfies Record<Step['kind'], number>

type ScriptStep = { kind: 'script'; node: ZfsNodeSummary; setupScript: string }
type Step =
  | { kind: 'form' }
  | ScriptStep
  | { kind: 'verify'; node: ZfsNodeSummary; script?: ScriptStep }

type VerifyState = VerifyZfsNodeResult | { ok: true; pools: null }

interface AddZfsNodeDialogProps {
  open: boolean
  nodes: readonly ZfsNodeSummary[]
  /** Epoch ms at which `nodes` was last fetched. */
  nodesUpdatedAt: number
  onClose: () => void
  onChanged: () => void
  /** Opens at the verify step for a node already added: a pending node, or one whose host key changed. */
  resumeNode?: ZfsNodeSummary | null
}

/** The script step and the Hosts page's setup script dialog grow to fit the script's longest line, up to the window's width. */
export const SETUP_SCRIPT_DIALOG_CLASS = 'w-fit max-w-[calc(100%-64px)]'

export function SetupScript({ name, script }: { name: string; script: string }) {
  return (
    <div className="flex w-min max-w-full flex-col gap-3">
      <p className="text-sm wrap-anywhere" data-testid="zfs-setup-intro">{setupScriptIntro(name)}</p>
      <CodeBlock title="Setup script" copyLabel="setup script" text={script} wrapToggle fitContent testId="zfs-setup-script" />
    </div>
  )
}

export function AddZfsNodeDialog({ open, nodes, nodesUpdatedAt, onClose, onChanged, resumeNode = null }: AddZfsNodeDialogProps) {
  const [step, setStep] = useState<Step>(resumeNode ? { kind: 'verify', node: resumeNode } : { kind: 'form' })
  const [prevResume, setPrevResume] = useState(resumeNode)
  const [prevOpen, setPrevOpen] = useState(open)
  const form = useForm<ZfsNodeFormValues, unknown, ZfsNodeFormOutput>({
    mode: 'onTouched',
    resolver: zodResolver(zfsNodeFormSchema),
    defaultValues: ZFS_NODE_FORM_DEFAULTS,
  })
  const { errors } = form.formState
  useLayoutEffect(() => {
    if (open) form.reset(ZFS_NODE_FORM_DEFAULTS)
  }, [open, form])
  const [formError, setFormError] = useState<string | null>(null)
  const [scan, setScan] = useState<ScanZfsNodeResult | null>(null)
  const [verify, setVerify] = useState<VerifyState | null>(null)
  const [callError, setCallError] = useState<string | null>(null)
  const [checkedAt, setCheckedAt] = useState(0)

  if (resumeNode !== prevResume || open !== prevOpen) {
    setPrevResume(resumeNode)
    setPrevOpen(open)
    if (open) {
      setStep(resumeNode ? { kind: 'verify', node: resumeNode } : { kind: 'form' })
      setScan(null)
      setVerify(null)
      setCallError(null)
      setFormError(null)
    }
  }

  // The worker keeps retrying a node whose check failed here. A list fetched before the check ended
  // can still hold the state from before the failure, so only a newer one counts.
  const checkFailed = callError !== null || scan?.ok === false || verify?.ok === false
  if (step.kind === 'verify' && checkFailed && nodesUpdatedAt >= checkedAt && nodes.find((node) => node.id === step.node.id)?.state === 'ok') {
    setVerify({ ok: true, pools: null })
    setScan(null)
    setCallError(null)
  }

  const create = useMutation({
    mutationFn: (values: ZfsNodeFormOutput) => createZfsNode({ data: { ...values, allowedFrom: values.allowedFrom ?? undefined } }),
    onSuccess: (result) => {
      if (!result.ok) {
        form.setError('name', { type: 'server', message: ZFS_NODE_NAME_TAKEN_MESSAGE })
        return
      }
      onChanged()
      setStep({ kind: 'script', node: result.node, setupScript: result.setupScript })
    },
    onError: (err) => {
      const refusal = serverFailureCopy(err, { labels: ZFS_NODE_FIELD_LABELS, fallback: ZFS_NODE_ADD_FAILED_MESSAGE })
      if (refusal.field && isFormField(refusal.field)) {
        form.setError(refusal.field, { type: 'server', message: refusal.message })
      } else {
        setFormError(refusal.message)
      }
    },
  })

  const scanKey = useMutation({
    mutationFn: (id: number) => scanZfsNodeHostKey({ data: { id } }),
    onMutate: () => {
      setScan(null)
      setVerify(null)
      setCallError(null)
    },
    onSuccess: (result) => {
      setCheckedAt(Date.now())
      setScan(result)
    },
    onError: (err) => {
      setCheckedAt(Date.now())
      setCallError(serverFnErrorMessage(err, ZFS_NODE_CHECK_FAILED_MESSAGE))
    },
  })

  const confirmKey = useMutation({
    mutationFn: ({ id, fingerprint }: { id: number; fingerprint: string }) => confirmZfsNodeHostKey({ data: { id, fingerprint } }),
    onMutate: () => setCallError(null),
    onSuccess: (result) => {
      setCheckedAt(Date.now())
      setVerify(result)
      onChanged()
    },
    onError: (err) => {
      setCheckedAt(Date.now())
      setCallError(serverFnErrorMessage(err, ZFS_NODE_CHECK_FAILED_MESSAGE))
    },
  })

  const resumeId = open ? resumeNode?.id ?? null : null
  const startScan = scanKey.mutate
  useEffect(() => {
    if (resumeId !== null) startScan(resumeId)
  }, [resumeId, startScan])

  const busy = create.isPending || scanKey.isPending || confirmKey.isPending
  useFocusRefusedField(form, create.isPending)

  async function submitForm(values: ZfsNodeFormOutput) {
    if (busy) return
    setFormError(null)
    await create.mutateAsync(values).catch(() => undefined)
  }

  function goVerify(script: ScriptStep) {
    setStep({ kind: 'verify', node: script.node, script })
    scanKey.mutate(script.node.id)
  }

  const script = step.kind === 'verify' ? step.script : undefined
  const confirmingKeyOf = step.kind === 'verify' && !script ? step.node.name : null

  return (
    <Dialog open={open} busy={busy} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogContent className={step.kind === 'script' ? SETUP_SCRIPT_DIALOG_CLASS : 'max-w-2xl'}>
        <DialogTitle>{confirmingKeyOf === null ? 'Add ZFS node' : `Confirm ${confirmingKeyOf}'s host key`}</DialogTitle>
        {confirmingKeyOf === null && <Stepper steps={ADD_ZFS_NODE_STEPS} activeStep={STEP_INDEX[step.kind]} className="px-6 pb-4" />}
        {step.kind === 'form' && (
          <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void form.handleSubmit(submitForm)(event) }}>
            <DialogBody className="flex flex-col gap-3 pt-1">
              <DialogDescription className="px-0">
                The app reads the node's pools over SSH with a key of its own, through a user that cannot change them.
              </DialogDescription>
              <Field id="zfs-node-name" label="Name" error={errors.name?.message}>
                {(control) => <Input {...control} disabled={busy} placeholder="pve1" {...form.register('name')} />}
              </Field>
              <div className="flex gap-3">
                <Field id="zfs-node-address" label="Address" error={errors.address?.message} className="flex-1 min-w-0">
                  {(control) => <Input {...control} disabled={busy} placeholder="192.168.1.10" {...form.register('address')} />}
                </Field>
                <Field id="zfs-node-port" label="SSH port" error={errors.port?.message} className="w-24">
                  {(control) => <Input {...control} inputMode="numeric" disabled={busy} {...form.register('port')} />}
                </Field>
              </div>
              <Field
                id="zfs-node-from"
                label="Worker address (optional)"
                error={errors.allowedFrom?.message}
                hint="When set, the node accepts the app's key only from this address. Separate several with commas."
              >
                {(control) => <Input {...control} disabled={busy} placeholder="192.168.1.5" {...form.register('allowedFrom')} />}
              </Field>
              {formError && <p role="alert" className="text-xs text-destructive">{formError}</p>}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="neutral" onClick={onClose}>Close</Button>
              <Button type="submit">
                {create.isPending && <Spinner className="size-4" />}
                Next
              </Button>
            </DialogFooter>
          </form>
        )}

        {step.kind === 'script' && (
          <>
            <DialogBody className="pt-1">
              <SetupScript name={step.node.name} script={step.setupScript} />
            </DialogBody>
            <DialogFooter>
              <Button variant="neutral" onClick={onClose}>Close</Button>
              <Button onClick={() => goVerify(step)}>I ran it, connect</Button>
            </DialogFooter>
          </>
        )}

        {step.kind === 'verify' && (
          <VerifyStep
            node={step.node}
            scan={scan}
            verify={verify}
            callError={callError}
            confirming={confirmKey.isPending}
            onScan={() => scanKey.mutate(step.node.id)}
            onConfirm={(fingerprint) => confirmKey.mutate({ id: step.node.id, fingerprint })}
            onBack={script && (() => setStep(script))}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

interface VerifyStepProps {
  node: ZfsNodeSummary
  scan: ScanZfsNodeResult | null
  verify: VerifyState | null
  callError: string | null
  confirming: boolean
  onScan: () => void
  onConfirm: (fingerprint: string) => void
  onBack?: () => void
  onClose: () => void
}

function VerifyStep({ node, scan, verify, callError, confirming, onScan, onConfirm, onBack, onClose }: VerifyStepProps) {
  let body: React.ReactNode = <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />Connecting to {node.name}…</div>
  const busy = useModalBusy()
  const [retried, setRetried] = useState(false)
  const connect = (label: string) => <Button onClick={() => { setRetried(true); onScan() }}>{label}</Button>
  let primary = connect(retried ? 'Try again' : 'Connect')

  if (callError) {
    body = <p role="alert" className="text-sm text-destructive">{callError}</p>
    primary = connect('Try again')
  } else if (verify?.ok) {
    body = <p role="status" className="text-sm text-success" data-testid="zfs-node-connected">{connectedMessage(node.name, verify.pools)}</p>
    primary = <Button onClick={onClose}>Done</Button>
  } else if (verify && !verify.ok) {
    body = <Alert variant="warning"><AlertDescription data-testid="zfs-node-verify-failure"><CommandText text={zfsProbeFailureMessage(node, verify.failure, 'dialog')} /></AlertDescription></Alert>
    primary = connect('Try again')
  } else if (scan && !scan.ok) {
    body = <Alert variant="warning"><AlertDescription data-testid="zfs-node-verify-failure"><CommandText text={zfsProbeFailureMessage(node, scan.failure, 'dialog')} /></AlertDescription></Alert>
    primary = connect('Try again')
  } else if (scan?.ok) {
    primary = <Button onClick={() => onConfirm(scan.fingerprint)}>{scan.confirmed ? 'Connect' : 'Confirm'}</Button>
    if (confirming) {
      body = <div className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner className="size-4" />Reading pools on {node.name}…</div>
    } else if (scan.confirmed) {
      body = <p className="text-sm">The host key matches the one confirmed before.</p>
    } else {
      body = (
        <div className="flex flex-col gap-2 text-sm" data-testid="zfs-host-key-confirm">
          <p>{hostKeyConfirmPrompt(node.name)}</p>
          <p className="rounded border border-border bg-level1 px-3 py-2 font-mono wrap-anywhere" data-testid="zfs-host-key-fingerprint">{scan.fingerprint}</p>
          <p className="break-words"><CommandText text={hostKeyWhereToFind(node.name)} /></p>
        </div>
      )
    }
  }

  return (
    <>
      <DialogBody className="pt-1 flex flex-col gap-3 wrap-anywhere">{body}</DialogBody>
      <DialogFooter>
        {onBack && !verify?.ok && <Button variant="neutral" className="mr-auto" onClick={onBack}>Back</Button>}
        {!verify?.ok && <Button variant="neutral" onClick={onClose}>Close</Button>}
        <Fragment key={busy ? 'busy' : 'idle'}>{primary}</Fragment>
      </DialogFooter>
    </>
  )
}
