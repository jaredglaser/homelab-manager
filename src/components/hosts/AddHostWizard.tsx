import { useState, useMemo, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { FormProvider, useForm, type FieldValues, type UseFormReturn } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import type { JWK } from 'jose'
import { Button } from '@/components/ui/button'
import { useFocusRefusedField } from '@/components/ui/field'
import type { HostStatus } from '@/lib/database/repositories/host-repository'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import { Spinner } from '@/components/ui/spinner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Stepper } from '@/components/ui/stepper'
import { getAgentImage } from '@/lib/hosts/host-utils'
import { generateAgentStackCompose, generateAgentStackEnv } from '@/lib/templates/agent-stack-compose'
import HostNameStep from '@/components/hosts/wizard-steps/HostNameStep'
import ComposeFileStep from '@/components/hosts/wizard-steps/ComposeFileStep'
import ConfigurationStep from '@/components/hosts/wizard-steps/ConfigurationStep'
import VerifyConnectionStep from '@/components/hosts/wizard-steps/VerifyConnectionStep'
import {
  ADD_HOST_FORM_DEFAULTS,
  firstContactAgentUrl,
  hostNameStepSchema,
  verifyStepSchema,
  type AddHostFormValues,
  type HostNameStepValues,
  type VerifyStepValues,
} from '@/components/hosts/add-host-form'

const WIZARD_STEPS = ['Host', 'Compose File', 'Configuration', 'Verify Connection'] as const

export interface PendingHostState {
  id: number
  name: string
  status: HostStatus
  publicJwk: JWK
}

interface AddHostWizardProps {
  /** Name of a half-set-up host to finish. The wizard then opens on Compose File, and the caller loads that host's keypair. */
  resumeName?: string
  isCreating: boolean
  isProvisioning: boolean
  provisionError: TlsFailureGuidance | null
  pendingHost: PendingHostState | null
  /** Settles with the server's refusal, or null once the pending host exists. */
  onCreateHost: (name: string, capabilities: { docker: boolean }) => Promise<ServerFailureCopy | null>
  /** Settles with a refusal of the agent address, or null. Every other failure arrives as `provisionError`. */
  onVerify: (hostId: number, agentUrl: string) => Promise<ServerFailureCopy | null>
  onCancelVerify: () => void
  onDiscard: () => void
  onClose: () => void
}

function StepForm<T extends FieldValues>({ form, onSubmit, children }: Readonly<{
  form: UseFormReturn<T, unknown, T>
  onSubmit: (values: T) => Promise<void> | void
  children: ReactNode
}>) {
  return (
    <FormProvider {...form}>
      <form noValidate className="flex flex-col gap-4" onSubmit={(event) => { void form.handleSubmit(onSubmit)(event) }}>
        {children}
      </form>
    </FormProvider>
  )
}

export default function AddHostWizard({
  resumeName,
  isCreating,
  isProvisioning,
  provisionError,
  pendingHost,
  onCreateHost,
  onVerify,
  onCancelVerify,
  onDiscard,
  onClose,
}: AddHostWizardProps) {
  const [activeStep, setActiveStep] = useState(resumeName === undefined ? 0 : 1)
  // What each step's Next accepted, which the files in the later steps are made from.
  const [values, setValues] = useState<AddHostFormValues>({ ...ADD_HOST_FORM_DEFAULTS, name: resumeName ?? ADD_HOST_FORM_DEFAULTS.name })
  const [createRefusal, setCreateRefusal] = useState<ServerFailureCopy | null>(null)
  const { name } = values

  // The step forms live here rather than in the steps, so a step left and returned to keeps its values, messages and submitted state.
  const hostNameForm = useForm<HostNameStepValues, unknown, HostNameStepValues>({
    mode: 'onTouched',
    resolver: zodResolver(hostNameStepSchema),
    defaultValues: { name: resumeName ?? ADD_HOST_FORM_DEFAULTS.name },
  })
  const verifyForm = useForm<VerifyStepValues, unknown, VerifyStepValues>({
    mode: 'onTouched',
    resolver: zodResolver(verifyStepSchema),
    defaultValues: { agentHost: ADD_HOST_FORM_DEFAULTS.agentHost, agentPort: ADD_HOST_FORM_DEFAULTS.agentPort },
  })
  useFocusRefusedField(verifyForm, isProvisioning)

  const currentStepName = WIZARD_STEPS[activeStep]
  const busy = isCreating || isProvisioning

  const agentStackConfig = useMemo(() => ({
    hostName: name,
    agentTrustedPubkey: pendingHost ? JSON.stringify(pendingHost.publicJwk) : '',
    agentImage: getAgentImage(),
    capabilities: { docker: true },
  }), [name, pendingHost])

  const composeYaml = useMemo(() => {
    if (!pendingHost) return null
    try {
      return generateAgentStackCompose(agentStackConfig)
    } catch {
      return '# Error generating compose file.'
    }
  }, [agentStackConfig, pendingHost])

  const envFile = useMemo(() => {
    if (!pendingHost) return null
    try {
      return generateAgentStackEnv(agentStackConfig)
    } catch {
      return '# Error generating .env file.'
    }
  }, [agentStackConfig, pendingHost])

  async function advance(next: AddHostFormValues) {
    setValues(next)
    setActiveStep(activeStep + 1)
    if (WIZARD_STEPS[activeStep + 1] !== 'Compose File') return
    setCreateRefusal(null)
    const refusal = await onCreateHost(next.name, { docker: true })
    if (!refusal) return
    if (refusal.field === 'name') {
      // The name field must be on screen before setError can focus it.
      flushSync(() => setActiveStep(0))
      hostNameForm.setError('name', { type: 'server', message: refusal.message }, { shouldFocus: true })
    } else {
      setCreateRefusal(refusal)
    }
  }

  async function handleVerify(step: VerifyStepValues) {
    if (!pendingHost || isProvisioning) return
    const refusal = await onVerify(pendingHost.id, firstContactAgentUrl(step))
    if (refusal) verifyForm.setError('agentHost', { type: 'server', message: refusal.message })
  }

  function handleReset() {
    onDiscard()
    setActiveStep(0)
    setValues(ADD_HOST_FORM_DEFAULTS)
    setCreateRefusal(null)
    hostNameForm.reset({ name: ADD_HOST_FORM_DEFAULTS.name })
    verifyForm.reset()
  }

  function footer(next: 'submit' | (() => void) | null, submitting = false) {
    return (
      <div className="flex items-start justify-between gap-2">
        <div className="shrink-0">
          {activeStep > 0 && (
            <Button size="sm" variant="ghost" className="text-foreground" onClick={() => setActiveStep(activeStep - 1)} disabled={busy}>
              Back
            </Button>
          )}
        </div>
        <div className="flex min-w-0 items-start gap-2">
          <Button size="sm" variant="ghost" className="shrink-0 text-foreground" onClick={onClose} disabled={busy}>
            Close
          </Button>
          <Button size="sm" variant="ghost" className="shrink-0 text-foreground" onClick={handleReset} disabled={busy}>
            Reset
          </Button>
          {next !== null && (
            <Button
              requires="admin"
              size="sm"
              className="shrink-0"
              type={next === 'submit' ? 'submit' : 'button'}
              onClick={next === 'submit' ? undefined : next}
              disabled={isCreating || submitting || (currentStepName === 'Compose File' && !pendingHost)}
            >
              Next
            </Button>
          )}
        </div>
      </div>
    )
  }

  let step: ReactNode
  if (currentStepName === 'Host') {
    step = (
      <StepForm form={hostNameForm} onSubmit={(accepted) => advance({ ...values, ...accepted })}>
        <div className="min-h-[200px]"><HostNameStep /></div>
        {footer('submit', hostNameForm.formState.isSubmitting)}
      </StepForm>
    )
  } else if (currentStepName === 'Verify Connection') {
    step = (
      <StepForm form={verifyForm} onSubmit={handleVerify}>
        <div className="min-h-[200px]">
          <VerifyConnectionStep
            isProvisioning={isProvisioning}
            isSubmitting={verifyForm.formState.isSubmitting}
            canVerify={!!pendingHost}
            error={provisionError}
            onCancel={onCancelVerify}
          />
        </div>
        {footer(null)}
      </StepForm>
    )
  } else {
    step = (
      <div className="flex flex-col gap-4">
        <div className="min-h-[200px]">
          {currentStepName === 'Compose File' && (
            <div className="flex flex-col gap-2">
              {createRefusal && (
                <Alert variant="error">
                  <AlertDescription>{createRefusal.message}</AlertDescription>
                </Alert>
              )}
              {isCreating ? (
                <div data-testid="step-compose-loading" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner className="size-3.5" />
                  Generating this host's keypair…
                </div>
              ) : composeYaml ? (
                <ComposeFileStep composeYaml={composeYaml} />
              ) : createRefusal ? null : (
                <p className="text-sm text-muted-foreground">The keypair is generated when you reach this step.</p>
              )}
            </div>
          )}

          {currentStepName === 'Configuration' && (
            <ConfigurationStep envFile={envFile ?? ''} />
          )}
        </div>
        {footer(() => setActiveStep(activeStep + 1))}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      <Stepper steps={WIZARD_STEPS} activeStep={activeStep} />
      {step}
    </div>
  )
}
