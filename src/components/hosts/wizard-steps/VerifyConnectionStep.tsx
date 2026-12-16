import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useFormContext } from 'react-hook-form'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Plus } from 'lucide-react'
import { Spinner } from '@/components/ui/spinner'
import { DocLink } from '@/components/shared/DocLink'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import type { VerifyStepValues } from '@/components/hosts/add-host-form'

export const VERIFY_KEEPS_RUNNING_MESSAGE = "Verification keeps running if you close this. The result shows on this host's row under Docker hosts."

interface VerifyConnectionStepProps {
  isProvisioning: boolean
  isSubmitting: boolean
  canVerify: boolean
  error: TlsFailureGuidance | null
  onClose: () => void
}

export default function VerifyConnectionStep({
  isProvisioning,
  isSubmitting,
  canVerify,
  error,
  onClose,
}: VerifyConnectionStepProps) {
  const { register, formState: { errors } } = useFormContext<VerifyStepValues>()

  return (
    <div className="flex flex-col gap-3" data-testid="step-verify">
      <p className="text-sm text-muted-foreground">
        Deploy the compose and .env from the previous steps on the target host, then enter where
        the agent is reachable. First contact is plain HTTP. Verifying enrolls a TLS certificate
        for the agent and moves the connection to HTTPS.
      </p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Field id="wizard-agent-host" label="Agent host or IP" error={errors.agentHost?.message} className="sm:col-span-2">
          {(control) => (
            <Input {...control} placeholder="192.168.1.10" disabled={isProvisioning} {...register('agentHost')} />
          )}
        </Field>
        <Field id="wizard-agent-port" label="Agent port" error={errors.agentPort?.message}>
          {(control) => (
            <Input {...control} placeholder="9090" inputMode="numeric" disabled={isProvisioning} {...register('agentPort')} />
          )}
        </Field>
      </div>
      <div className="flex items-start justify-end gap-2">
        {isProvisioning && (
          <Button size="sm" variant="outline" onClick={onClose} data-testid="close-while-verifying">
            Close
          </Button>
        )}
        <Button
          size="sm"
          className="shrink-0"
          type="submit"
          disabled={!canVerify || isProvisioning || isSubmitting}
        >
          {isProvisioning ? <Spinner className="size-3.5" /> : <Plus size={14} />}
          {isProvisioning ? 'Verifying…' : 'Verify Connection'}
        </Button>
      </div>
      {isProvisioning && (
        <p className="text-xs text-muted-foreground text-right" role="status">{VERIFY_KEEPS_RUNNING_MESSAGE}</p>
      )}

      {error && (
        <Alert variant="error" className="mt-2">
          <AlertDescription className="w-full">
            <p className="text-sm mb-2">{error.message}</p>
            {!error.retryUseless && (
              <p className="text-sm mb-2">Use Re-run provisioning below.</p>
            )}
            {error.docAnchor && (
              <p className="text-sm mb-2">
                See the <DocLink anchor={error.docAnchor}>TLS recovery steps</DocLink> in the self-hosting guide.
              </p>
            )}
            <Button type="submit" size="sm" variant="outline" disabled={!canVerify || isProvisioning || isSubmitting} data-testid="rerun-provisioning">
              {isProvisioning ? <Spinner className="size-3.5" /> : <Plus size={14} />}
              Re-run provisioning
            </Button>
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}
