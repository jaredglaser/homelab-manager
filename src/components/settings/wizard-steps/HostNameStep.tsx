import { useFormContext } from 'react-hook-form'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import type { HostNameStepValues } from '@/components/settings/add-host-form'

export default function HostNameStep() {
  const { register, formState: { errors } } = useFormContext<HostNameStepValues>()

  return (
    <div className="flex flex-col gap-3" data-testid="step-host-name">
      <Field
        id="wizard-host-name"
        label="Host Name"
        error={errors.name?.message}
        hint={<>Used as the agent's <code>AGENT_HOST_NAME</code>, so it goes into the files in the next steps.</>}
      >
        {(fieldControl) => <Input {...fieldControl} placeholder="dev-machine" {...register('name')} />}
      </Field>
      <p className="text-xs text-muted-foreground">
        The agent manages Docker on this host. To read a machine's ZFS pools, add it under ZFS nodes on the Hosts page.
      </p>
    </div>
  )
}
