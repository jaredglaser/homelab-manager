import { useLayoutEffect, useRef } from 'react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { useFormContext } from 'react-hook-form'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { DocLink } from '@/components/shared/DocLink'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import type { VerifyStepValues } from '@/components/hosts/add-host-form'

export const VERIFY_KEEPS_RUNNING_MESSAGE = "Verification keeps running if you close this. The result shows on this host's row under Docker hosts."

interface VerifyConnectionStepProps {
  isProvisioning: boolean
  error: TlsFailureGuidance | null
}

export default function VerifyConnectionStep({ isProvisioning, error }: VerifyConnectionStepProps) {
  const { register, formState: { errors } } = useFormContext<VerifyStepValues>()
  const errorRef = useRef<HTMLDivElement>(null)
  // Also when the run ends, because the Back button returning can wrap the footer onto a second line.
  useLayoutEffect(() => { errorRef.current?.scrollIntoView({ block: 'nearest' }) }, [error, isProvisioning])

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
      {isProvisioning && (
        <p className="text-xs text-muted-foreground" role="status">{VERIFY_KEEPS_RUNNING_MESSAGE}</p>
      )}

      {error && (
        <Alert ref={errorRef} variant="error" className="mt-2">
          <AlertDescription className="flex w-full flex-col gap-2">
            <p className="text-sm">{error.message}</p>
            {!error.retryUseless && (
              <p className="text-sm">Use Re-run provisioning below.</p>
            )}
            {error.docAnchor && (
              <p className="text-sm">
                See the <DocLink anchor={error.docAnchor}>TLS recovery steps</DocLink> in the self-hosting guide.
              </p>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  )
}
