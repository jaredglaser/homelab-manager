import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogBody, DialogFooter } from '@/components/ui/dialog'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Field, useFocusRefusedField } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { agentUrlSchema } from '@/data/hosts/schemas'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { Spinner } from '@/components/ui/spinner'
import { TLS_DIR_NAME } from '@/lib/templates/agent-stack-compose'
import { nameList } from '@/lib/utils/name-list'

interface RemoveDialogProps {
  open: boolean
  hostName: string
  isOnline: boolean
  /** The app's stacks last seen running on the host, or null when that is not known. */
  runningStacks: string[] | null
  error: string | null
  isRemoving: boolean
  onConfirm: () => void
  onClose: () => void
}

export const UNKNOWN_STACKS_MESSAGE = 'Stacks that run on this host keep running. The app cannot stop them after the removal.'

export function runningStacksMessage(stacks: string[], isOnline: boolean): string {
  const one = stacks.length === 1
  const them = one ? 'it' : 'them'
  const running = isOnline ? `${one ? 'keeps' : 'keep'} running` : `${one ? 'was' : 'were'} last seen running`
  const firstStep = isOnline ? 'cancel and tear' : 'cancel, bring the host back online and tear'
  return `${stacks.length} ${one ? 'stack' : 'stacks'} ${running} on this host: ${nameList(stacks)}. The app cannot stop ${them} after the removal. To stop ${them}, ${firstStep} ${them} down first.`
}

function stacksLeftRunning(stacks: string[] | null, isOnline: boolean): string | null {
  if (stacks === null) return UNKNOWN_STACKS_MESSAGE
  return stacks.length > 0 ? runningStacksMessage(stacks, isOnline) : null
}

export function RemoveDialog({ open, hostName, isOnline, runningStacks, error, isRemoving, onConfirm, onClose }: RemoveDialogProps) {
  const stacksMessage = stacksLeftRunning(runningStacks, isOnline)
  return (
    <ConfirmDialog
      open={open}
      title="Remove host"
      description={
        <>
          <span className="block">Remove <strong>{hostName}</strong>? This will also delete all deploy history for this host.</span>
          {stacksMessage && <span className="mt-2 block">{stacksMessage}</span>}
          <span className="mt-2 block">
            The agent keeps running too. Stop it on the host. If you want to add this host again later, also delete the
            folder <code className="font-mono">{TLS_DIR_NAME}</code> in its stacks folder.
          </span>
        </>
      }
      error={error}
      confirmLabel="Remove"
      busy={isRemoving}
      onConfirm={onConfirm}
      onClose={onClose}
    />
  )
}

export const PLAINTEXT_ENROLL_TITLE = 'Enroll over plain HTTP?'
export const PLAINTEXT_ENROLL_CONFIRM_LABEL = 'Enroll over plain HTTP'

export function plaintextEnrollMessage(hostName: string): string {
  return `The agent on ${hostName} has no certificate and answers over plain HTTP. The dashboard cannot check that the certificate it gets back comes from this agent, and would trust it from then on. Continue only if you removed the agent's certificate files yourself.`
}

interface PlaintextEnrollDialogProps {
  host: { id: number; name: string } | null
  onConfirm: (host: { id: number; name: string }) => void
  onClose: (host: { id: number; name: string }) => void
}

export function PlaintextEnrollDialog({ host, onConfirm, onClose }: PlaintextEnrollDialogProps) {
  const [popup, setPopup] = useState<HTMLElement | null>(null)
  const [asked, setAsked] = useState(host)
  if (popup === null && asked?.id !== host?.id) setAsked(host)
  const asking = asked?.id === host?.id ? host : null

  return (
    <ConfirmDialog
      ref={setPopup}
      open={asking !== null}
      yieldToOtherModals
      title={PLAINTEXT_ENROLL_TITLE}
      description={asked && plaintextEnrollMessage(asked.name)}
      confirmLabel={PLAINTEXT_ENROLL_CONFIRM_LABEL}
      busy={false}
      onConfirm={() => { if (asking) onConfirm(asking) }}
      onClose={() => { if (asking) onClose(asking) }}
    />
  )
}

interface EditDialogProps {
  open: boolean
  host: Pick<AgentInventoryEntry, 'id' | 'name' | 'agentUrl'> | null
  isUpdating: boolean
  /** Settles with the server's refusal, or null once saved. */
  onConfirm: (hostId: number, name: string, agentUrl: string) => Promise<ServerFailureCopy | null>
  onClose: () => void
}

const editHostFormSchema = z.object({ agentUrl: z.string().trim().pipe(agentUrlSchema) })
type EditHostFormValues = z.infer<typeof editHostFormSchema>

export function EditDialog({ open, host, isUpdating, onConfirm, onClose }: EditDialogProps) {
  const form = useForm<EditHostFormValues>({
    mode: 'onTouched',
    values: { agentUrl: host?.agentUrl ?? '' },
    resolver: zodResolver(editHostFormSchema),
  })

  const { isSubmitting, errors } = form.formState
  const busy = isUpdating || isSubmitting
  useFocusRefusedField(form, busy)

  const handleSave = form.handleSubmit(async ({ agentUrl }) => {
    if (!host || busy) return
    const refusal = await onConfirm(host.id, host.name, agentUrl)
    if (refusal?.field === 'agentUrl') form.setError('agentUrl', { type: 'server', message: refusal.message })
  })

  return (
    <Dialog open={open} busy={busy} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogContent>
        <DialogTitle>Edit host</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void handleSave(event) }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            <Field
              id="edit-host-name"
              label="Host name"
              hint="Name is fixed after enrollment. To rename, remove and re-add the host."
            >
              {(control) => <Input {...control} value={host?.name ?? ''} disabled aria-label="Edit host name" />}
            </Field>
            <Field id="edit-agent-url" label="Agent URL" error={errors.agentUrl?.message}>
              {(control) => (
                <Input {...control} disabled={busy} aria-label="Edit agent URL" {...form.register('agentUrl')} />
              )}
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="neutral" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!host}>
              {busy && <Spinner className="size-4" />}
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
