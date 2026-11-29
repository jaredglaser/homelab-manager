import { useEffect } from 'react'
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
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { agentUrlSchema } from '@/data/hosts/schemas'
import type { HostListItem } from '@/lib/hosts/host-utils'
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

interface EditDialogProps {
  open: boolean
  host: HostListItem | null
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
  const urlRefused = errors.agentUrl?.type === 'server'
  const { setFocus } = form

  useEffect(() => {
    if (!busy && urlRefused) setFocus('agentUrl')
  }, [busy, urlRefused, setFocus])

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
