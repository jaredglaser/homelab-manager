import { useEffect } from 'react'
import { Controller, useFormContext } from 'react-hook-form'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { CapabilitiesStepValues } from '@/components/settings/add-host-form'
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy'

const CAPABILITIES_ERROR_ID = 'wizard-capabilities-error'

interface CapabilitiesStepProps {
  /** A name the server refused after this step was left. */
  nameRefusal: ServerFailureCopy | null
  onZfsChange: (zfs: boolean) => void
}

export default function CapabilitiesStep({ nameRefusal, onZfsChange }: Readonly<CapabilitiesStepProps>) {
  const { register, control, getValues, setValue, setError, formState: { errors } } = useFormContext<CapabilitiesStepValues>()
  const capabilitiesError = errors.zfs?.message

  useEffect(() => {
    if (!nameRefusal) return
    // This form is new, so an untouched name would keep the message until it is left instead of clearing as it is edited.
    setValue('name', getValues('name'), { shouldTouch: true })
    setError('name', { type: 'server', message: nameRefusal.message }, { shouldFocus: true })
  }, [nameRefusal, getValues, setValue, setError])

  return (
    <div className="flex flex-col gap-3" data-testid="step-capabilities">
      <Field
        id="wizard-host-name"
        label="Host Name"
        error={errors.name?.message}
        hint={<>Used as the agent's <code>AGENT_HOST_NAME</code>, so it goes into the files in the next steps.</>}
      >
        {(fieldControl) => <Input {...fieldControl} placeholder="dev-machine" {...register('name')} />}
      </Field>
      <p className="text-sm text-muted-foreground">
        Select the capabilities this host will provide:
      </p>
      <div className="flex items-center gap-2">
        <Controller
          name="docker"
          control={control}
          rules={{ deps: ['zfs'] }}
          render={({ field }) => (
            <Checkbox
              id="capability-docker"
              ref={field.ref}
              checked={field.value}
              onCheckedChange={field.onChange}
              onBlur={field.onBlur}
              aria-label="Docker capability"
              aria-describedby={capabilitiesError ? CAPABILITIES_ERROR_ID : undefined}
            />
          )}
        />
        <Label htmlFor="capability-docker" className="cursor-pointer">Docker</Label>
      </div>
      <div className="flex items-center gap-2">
        <Controller
          name="zfs"
          control={control}
          render={({ field }) => (
            <Checkbox
              id="capability-zfs"
              ref={field.ref}
              checked={field.value}
              onCheckedChange={(checked) => {
                field.onChange(checked)
                onZfsChange(checked)
              }}
              onBlur={field.onBlur}
              aria-label="ZFS capability"
              aria-describedby={capabilitiesError ? CAPABILITIES_ERROR_ID : undefined}
            />
          )}
        />
        <Label htmlFor="capability-zfs" className="cursor-pointer">ZFS</Label>
      </div>
      {capabilitiesError
        ? <FieldError id={CAPABILITIES_ERROR_ID}>{capabilitiesError}</FieldError>
        : <div aria-hidden className="min-h-8" />}
    </div>
  )
}
