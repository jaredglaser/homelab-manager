import { useState, useMemo, type ReactNode } from 'react'
import { FormProvider, useForm, type DefaultValues, type FieldValues, type UseFormReturn } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import type { z } from 'zod'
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
  createError: ServerFailureCopy | null
  provisionError: TlsFailureGuidance | null
  pendingHost: PendingHostState | null
  onCreateHost: (name: string, capabilities: { docker: boolean; zfs: boolean }) => void
  onVerify: (hostId: number, agentUrl: string) => void
  onCancelVerify: () => void
  onDiscard: () => void
}

function parseGatedId(enabled: boolean, raw: string): number | undefined {
  if (!enabled || raw === '') return undefined
  return Number(raw)
}

interface StepFormProps<T extends FieldValues> {
  schema: z.ZodType<T, T>
  defaultValues: DefaultValues<T>
  onSubmit: (values: T) => void
  children: (form: UseFormReturn<T>) => ReactNode
}

function StepForm<T extends FieldValues>({ schema, defaultValues, onSubmit, children }: Readonly<StepFormProps<T>>) {
  const form = useForm<T, unknown, T>({ mode: 'onTouched', resolver: zodResolver(schema), defaultValues })
  return (
    <FormProvider {...form}>
      <form noValidate className="flex flex-col gap-4" onSubmit={(event) => { void form.handleSubmit(onSubmit)(event) }}>
        {children(form)}
      </form>
    </FormProvider>
  )
}

export default function AddHostWizard({
  isCreating,
  isProvisioning,
  createError,
  provisionError,
  pendingHost,
  onCreateHost,
  onVerify,
  onCancelVerify,
  onDiscard,
}: AddHostWizardProps) {
  const [stepIndex, setStepIndex] = useState(0)
  const [values, setValues] = useState<AddHostFormValues>(ADD_HOST_FORM_DEFAULTS)
  const [resetCount, setResetCount] = useState(0)
  const [dismissedRefusal, setDismissedRefusal] = useState<ServerFailureCopy | null>(null)
  const { name, docker, zfs, hlmZfsUid, hlmZfsGid, dockerGid } = values

  // A refused name holds the wizard on the first step until that step is submitted again.
  const nameRefusal = createError?.field === 'name' && createError !== dismissedRefusal ? createError : null
  const activeStep = nameRefusal ? 0 : stepIndex

  const visibleSteps = useMemo(() => stepsFor(zfs), [zfs])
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

  function advance(next: AddHostFormValues) {
    setValues(next)
    if (stepsFor(next.zfs)[activeStep + 1] === 'Compose File') {
      onCreateHost(next.name, { docker: next.docker, zfs: next.zfs })
    }
    setStepIndex(activeStep + 1)
  }

  function handleCapabilitiesNext(step: CapabilitiesStepValues) {
    if (nameRefusal) setDismissedRefusal(nameRefusal)
    advance({ ...values, ...step })
  }

  function handleBack(step?: Partial<AddHostFormValues>) {
    if (step) setValues({ ...values, ...step })
    setStepIndex(Math.max(activeStep - 1, 0))
  }

  function handleVerify(step: VerifyStepValues) {
    setValues({ ...values, ...step })
    if (!pendingHost || isProvisioning) return
    onVerify(pendingHost.id, firstContactAgentUrl(step))
  }

  function handleReset() {
    onDiscard()
    setStepIndex(0)
    setValues(ADD_HOST_FORM_DEFAULTS)
    setDismissedRefusal(createError)
    setResetCount((count) => count + 1)
  }

  function footer(onBack: () => void, next: 'submit' | (() => void) | null) {
    return (
      <div className="flex items-start justify-between gap-2">
        <div className="shrink-0">
          {activeStep > 0 && (
            <Button size="sm" variant="ghost" className="text-foreground" onClick={onBack} disabled={busy}>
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

  const stepKey = `${currentStepName}-${resetCount}`
  let step: ReactNode
  if (currentStepName === 'Capabilities') {
    step = (
      <StepForm key={stepKey} schema={capabilitiesStepSchema} defaultValues={{ name, docker, zfs }} onSubmit={handleCapabilitiesNext}>
        {() => (
          <>
            <div className="min-h-[200px]">
              <CapabilitiesStep nameRefusal={nameRefusal} onZfsChange={(checked) => setValues({ ...values, zfs: checked })} />
            </div>
            {footer(() => handleBack(), 'submit')}
          </>
        )}
      </StepForm>
    )
  } else if (currentStepName === 'ZFS Setup') {
    step = (
      <StepForm<ZfsSetupStepValues>
        key={stepKey}
        schema={zfsSetupStepSchema(docker)}
        defaultValues={{ hlmZfsUid, hlmZfsGid, dockerGid }}
        onSubmit={(ids) => advance({ ...values, ...ids })}
      >
        {(form) => (
          <>
            <div className="min-h-[200px]"><ZfsSetupStep docker={docker} /></div>
            {footer(() => handleBack(form.getValues()), 'submit')}
          </>
        )}
      </StepForm>
    )
  } else if (currentStepName === 'Verify Connection') {
    step = (
      <StepForm<VerifyStepValues>
        key={stepKey}
        schema={verifyStepSchema}
        defaultValues={{ agentHost: values.agentHost, agentPort: values.agentPort }}
        onSubmit={handleVerify}
      >
        {(form) => (
          <>
            <div className="min-h-[200px]">
              <VerifyConnectionStep
                isProvisioning={isProvisioning}
                canVerify={!!pendingHost}
                error={provisionError}
                onCancel={onCancelVerify}
              />
            </div>
            {footer(() => handleBack(form.getValues()), null)}
          </>
        )}
      </StepForm>
    )
  } else {
    step = (
      <div className="flex flex-col gap-4">
        <div className="min-h-[200px]">
          {currentStepName === 'Compose File' && (
            <div className="flex flex-col gap-2">
              {createError && createError.field === null && (
                <Alert variant="error">
                  <AlertDescription>{createError.message}</AlertDescription>
                </Alert>
              )}
              {isCreating ? (
                <div data-testid="step-compose-loading" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Spinner className="size-3.5" />
                  Generating this host's keypair…
                </div>
              ) : composeYaml ? (
                <ComposeFileStep composeYaml={composeYaml} />
              ) : createError?.field !== null ? (
                <p className="text-sm text-muted-foreground">The keypair is generated when you reach this step.</p>
              ) : null}
            </div>
          )}

          {currentStepName === 'Configuration' && (
            <ConfigurationStep envFile={envFile ?? ''} />
          )}
        </div>
        {footer(() => handleBack(), () => setStepIndex(activeStep + 1))}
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
