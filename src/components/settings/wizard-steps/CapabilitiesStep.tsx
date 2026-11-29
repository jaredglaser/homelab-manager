import { Controller, useFormContext } from 'react-hook-form'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { CapabilitiesStepValues } from '@/components/settings/add-host-form'

const CAPABILITIES_ERROR_ID = 'wizard-capabilities-error'

export default function CapabilitiesStep() {
  const { register, control, formState: { errors } } = useFormContext<CapabilitiesStepValues>()
  const capabilitiesError = errors.zfs?.message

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
              aria-invalid={Boolean(capabilitiesError)}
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
              onCheckedChange={field.onChange}
              onBlur={field.onBlur}
              aria-label="ZFS capability"
              aria-invalid={Boolean(capabilitiesError)}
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
