import { useEffect, useState, useMemo, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { FormProvider, useForm, useWatch, type FieldValues, type UseFormReturn } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Button } from '@/components/ui/button'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'
import type { TlsFailureGuidance } from '@/lib/errors/tls-failure-copy'
import { Spinner } from '@/components/ui/spinner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Stepper } from '@/components/ui/stepper'
import { getAgentImage } from '@/lib/hosts/host-utils'
import { generateAgentStackCompose, generateAgentStackEnv } from '@/lib/templates/agent-stack-compose'
import CapabilitiesStep from '@/components/settings/wizard-steps/CapabilitiesStep'
import ZfsSetupStep from '@/components/settings/wizard-steps/ZfsSetupStep'
import ComposeFileStep from '@/components/settings/wizard-steps/ComposeFileStep'
import ConfigurationStep from '@/components/settings/wizard-steps/ConfigurationStep'
import VerifyConnectionStep from '@/components/settings/wizard-steps/VerifyConnectionStep'
import {
  ADD_HOST_FORM_DEFAULTS,
  capabilitiesStepSchema,
  firstContactAgentUrl,
  verifyStepSchema,
  zfsSetupStepSchema,
  type AddHostFormValues,
  type CapabilitiesStepValues,
  type VerifyStepValues,
  type ZfsSetupStepValues,
} from '@/components/settings/add-host-form'

const WIZARD_STEPS = ['Capabilities', 'ZFS Setup', 'Compose File', 'Configuration', 'Verify Connection'] as const

function stepsFor(zfs: boolean): string[] {
  if (zfs) return [...WIZARD_STEPS]
  return [WIZARD_STEPS[0], WIZARD_STEPS[2], WIZARD_STEPS[3], WIZARD_STEPS[4]]
}

export interface PendingHostState {
  id: number
  name: string
  status: string
  publicJwk: unknown
}

interface AddHostWizardProps {
  isCreating: boolean
  isProvisioning: boolean
  provisionError: TlsFailureGuidance | null
  pendingHost: PendingHostState | null
  /** Settles with the server's refusal, or null once the pending host exists. */
  onCreateHost: (name: string, capabilities: { docker: boolean; zfs: boolean }) => Promise<ServerFailureCopy | null>
  /** Settles with a refusal of the agent address, or null. Every other failure arrives as `provisionError`. */
  onVerify: (hostId: number, agentUrl: string) => Promise<ServerFailureCopy | null>
  onCancelVerify: () => void
  onDiscard: () => void
}

function parseGatedId(enabled: boolean, raw: string): number | undefined {
  if (!enabled || raw === '') return undefined
  return Number(raw)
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
  isCreating,
  isProvisioning,
  provisionError,
  pendingHost,
  onCreateHost,
  onVerify,
  onCancelVerify,
  onDiscard,
}: AddHostWizardProps) {
  const [activeStep, setActiveStep] = useState(0)
  // What each step's Next accepted, which the files in the later steps are made from.
  const [values, setValues] = useState<AddHostFormValues>(ADD_HOST_FORM_DEFAULTS)
  const [createRefusal, setCreateRefusal] = useState<ServerFailureCopy | null>(null)
  const { name, docker, zfs, hlmZfsUid, hlmZfsGid, dockerGid } = values

  // The step forms live here rather than in the steps, so a step left and returned to keeps its values, messages and submitted state.
  const capabilitiesForm = useForm<CapabilitiesStepValues, unknown, CapabilitiesStepValues>({
    mode: 'onTouched',
    resolver: zodResolver(capabilitiesStepSchema),
    defaultValues: { name: ADD_HOST_FORM_DEFAULTS.name, docker: ADD_HOST_FORM_DEFAULTS.docker, zfs: ADD_HOST_FORM_DEFAULTS.zfs },
  })
  const zfsForm = useForm<ZfsSetupStepValues, unknown, ZfsSetupStepValues>({
    mode: 'onTouched',
    resolver: zodResolver(zfsSetupStepSchema(docker)),
    defaultValues: { hlmZfsUid: '', hlmZfsGid: '', dockerGid: '' },
  })
  const verifyForm = useForm<VerifyStepValues, unknown, VerifyStepValues>({
    mode: 'onTouched',
    resolver: zodResolver(verifyStepSchema),
    defaultValues: { agentHost: ADD_HOST_FORM_DEFAULTS.agentHost, agentPort: ADD_HOST_FORM_DEFAULTS.agentPort },
  })
  const zfsChecked = useWatch({ control: capabilitiesForm.control, name: 'zfs' })
  const agentAddressRefused = verifyForm.formState.errors.agentHost?.type === 'server'
  const { setFocus: focusVerifyField } = verifyForm

  // The agent fields are disabled while provisioning, so the refused one can take focus only after it.
  useEffect(() => {
    if (!isProvisioning && agentAddressRefused) focusVerifyField('agentHost')
  }, [isProvisioning, agentAddressRefused, focusVerifyField])

  const visibleSteps = useMemo(() => stepsFor(zfsChecked), [zfsChecked])
  const currentStepName = visibleSteps[activeStep]
  const busy = isCreating || isProvisioning

  const agentStackConfig = useMemo(() => ({
    hostName: name,
    agentTrustedPubkey: pendingHost ? JSON.stringify(pendingHost.publicJwk) : '',
    agentImage: getAgentImage(),
    capabilities: { docker, zfs },
    hlmZfsUid: parseGatedId(zfs, hlmZfsUid),
    hlmZfsGid: parseGatedId(zfs, hlmZfsGid),
    dockerGid: parseGatedId(docker && zfs, dockerGid),
  }), [name, docker, zfs, hlmZfsUid, hlmZfsGid, dockerGid, pendingHost])

  const composeYaml = useMemo(() => {
    if (!pendingHost) return null
    try {
      return generateAgentStackCompose(agentStackConfig)
    } catch {
      return '# Error generating compose file. Check ZFS UID/GID values.'
    }
  }, [agentStackConfig, pendingHost])

  const envFile = useMemo(() => {
    if (!pendingHost) return null
    try {
      return generateAgentStackEnv(agentStackConfig)
    } catch {
      return '# Error generating .env file. Check ZFS UID/GID values.'
    }
  }, [agentStackConfig, pendingHost])

  async function advance(next: AddHostFormValues) {
    setValues(next)
    setActiveStep(activeStep + 1)
    if (stepsFor(next.zfs)[activeStep + 1] !== 'Compose File') return
    setCreateRefusal(null)
    const refusal = await onCreateHost(next.name, { docker: next.docker, zfs: next.zfs })
    if (!refusal) return
    if (refusal.field === 'name') {
      // The name field must be on screen before setError can focus it.
      flushSync(() => setActiveStep(0))
      capabilitiesForm.setError('name', { type: 'server', message: refusal.message }, { shouldFocus: true })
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
    capabilitiesForm.reset()
    zfsForm.reset()
    verifyForm.reset()
  }

  function footer(next: 'submit' | (() => void) | null) {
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
              disabled={isCreating || (currentStepName === 'Compose File' && !pendingHost)}
            >
              Next
            </Button>
          )}
        </div>
      </div>
    )
  }

  let step: ReactNode
  if (currentStepName === 'Capabilities') {
    step = (
      <StepForm form={capabilitiesForm} onSubmit={(accepted) => advance({ ...values, ...accepted })}>
        <div className="min-h-[200px]"><CapabilitiesStep /></div>
        {footer('submit')}
      </StepForm>
    )
  } else if (currentStepName === 'ZFS Setup') {
    step = (
      <StepForm form={zfsForm} onSubmit={(accepted) => advance({ ...values, ...accepted })}>
        <div className="min-h-[200px]"><ZfsSetupStep docker={docker} /></div>
        {footer('submit')}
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
    <div className="flex flex-col gap-4 pt-4 border-t border-border">
      <p className="text-sm font-medium">Add Host</p>
      <Stepper steps={visibleSteps} activeStep={activeStep} />
      {step}
    </div>
  )
}
