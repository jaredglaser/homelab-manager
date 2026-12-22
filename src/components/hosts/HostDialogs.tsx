import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogBody,
  DialogFooter,
} from '@/components/ui/dialog'
import { Field, useFocusRefusedField } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { agentUrlSchema } from '@/data/hosts/schemas'
import type { AgentInventoryEntry } from '@/lib/hosts/agent-inventory'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import { Spinner } from '@/components/ui/spinner';

interface RemoveDialogProps {
  open: boolean
  hostName: string
  isRemoving: boolean
  onConfirm: () => void
  onClose: () => void
}

export function RemoveDialog({ open, hostName, isRemoving, onConfirm, onClose }: RemoveDialogProps) {
  return (
    <Dialog open={open} busy={isRemoving} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <DialogContent className="w-auto min-w-75">
        <DialogTitle>Remove Host</DialogTitle>
        <DialogBody>
          <DialogDescription className="px-0">
            Remove <strong>{hostName}</strong>? This will also delete all deploy history for this host. The agent stack on that host will need to be stopped manually.
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="ghost" className="text-destructive" onClick={onConfirm}>
            {isRemoving ? <Spinner className="size-4" /> : 'Remove'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export const PLAINTEXT_ENROLL_TITLE = 'Enroll over plain HTTP?'
export const PLAINTEXT_ENROLL_CONFIRM_LABEL = 'Enroll over plain HTTP'

export function plaintextEnrollMessage(hostName: string): string {
  return `The agent on ${hostName} has no certificate and answers over plain HTTP. The dashboard cannot check that the certificate it gets back comes from this agent, and would trust it from then on. Continue only if you removed the agent's certificate files yourself.`
}

interface PlaintextEnrollDialogProps {
  /** The host to ask about next, or null when there is nothing to ask. */
  host: { id: number; name: string } | null
  onConfirm: (host: { id: number; name: string }) => void
  onClose: (host: { id: number; name: string }) => void
}

export function PlaintextEnrollDialog({ host, onConfirm, onClose }: PlaintextEnrollDialogProps) {
  const [popup, setPopup] = useState<HTMLElement | null>(null)
  const [asked, setAsked] = useState(host)
  // The host only changes once the popup is gone, so a click meant for one host never consents for the next.
  if (popup === null && asked?.id !== host?.id) setAsked(host)
  const answerable = host !== null && asked?.id === host.id

  return (
    <Dialog open={answerable} yieldToOtherModals busy={false} onOpenChange={(isOpen) => { if (!isOpen && answerable) onClose(host) }}>
      <DialogContent ref={setPopup} className="max-w-md">
        <DialogTitle>{PLAINTEXT_ENROLL_TITLE}</DialogTitle>
        <DialogBody>
          <DialogDescription className="px-0">{asked && plaintextEnrollMessage(asked.name)}</DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => { if (answerable) onClose(host) }}>Cancel</Button>
          <Button variant="ghost" onClick={() => { if (answerable) onConfirm(host) }}>{PLAINTEXT_ENROLL_CONFIRM_LABEL}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
        <DialogTitle>Edit Host</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void handleSave(event) }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            <Field
              id="edit-host-name"
              label="Host Name"
              hint="Name is fixed after enrollment. To rename, remove and re-add the host."
            >
              {(control) => <Input {...control} value={host?.name ?? ''} disabled aria-label="Edit Host Name" />}
            </Field>
            <Field id="edit-agent-url" label="Agent URL" error={errors.agentUrl?.message}>
              {(control) => (
                <Input {...control} disabled={busy} aria-label="Edit Agent URL" {...form.register('agentUrl')} />
              )}
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!host}>
              {busy ? <Spinner className="size-4" /> : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
