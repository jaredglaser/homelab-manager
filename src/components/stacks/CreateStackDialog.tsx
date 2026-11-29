import { useEffect } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import type { ServerFailureCopy } from '@/lib/errors/server-fn-error-copy';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { createStackSchema } from '@/data/stacks/schemas';

const createStackFormSchema = createStackSchema.extend({
  stackName: z.string().trim().pipe(createStackSchema.shape.stackName),
});
type CreateStackInput = z.infer<typeof createStackFormSchema>;

const NO_HOSTS_MESSAGE = 'Add a host under Settings, then Managed Hosts.';

type CreateStackField = keyof CreateStackInput;
const FIELDS: readonly CreateStackField[] = ['stackName', 'host', 'autoDeploy'];

interface CreateStackDialogProps {
  open: boolean;
  onClose: () => void;
  /** Settles with the server's refusal, or null once the stack exists. */
  onSubmit: (input: CreateStackInput) => Promise<ServerFailureCopy | null>;
  hosts: string[];
  isLoading: boolean;
}

export default function CreateStackDialog({
  open,
  onClose,
  onSubmit,
  hosts,
  isLoading,
}: CreateStackDialogProps) {
  const form = useForm<CreateStackInput>({
    mode: 'onTouched',
    defaultValues: { stackName: '', host: hosts[0] ?? '', autoDeploy: false },
    resolver: zodResolver(createStackFormSchema),
  });
  const { control, reset, setValue, getValues, setError, setFocus } = form;
  const { errors, isSubmitting } = form.formState;
  const busy = isLoading || isSubmitting;
  const showsHost = hosts.length > 1;
  const refusedField = FIELDS.find((field) => errors[field]?.type === 'server');

  // The fields are disabled while the request runs, so the one the server refused can take focus only after it.
  useEffect(() => {
    if (!busy && refusedField) setFocus(refusedField);
  }, [busy, refusedField, setFocus]);

  useEffect(() => {
    if (open) reset({ stackName: '', host: hosts[0] ?? '', autoDeploy: false });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reconcile host selection when the available hosts list changes (e.g., background refresh)
  useEffect(() => {
    if (!open) return;
    if (!hosts.includes(getValues('host'))) setValue('host', hosts[0] ?? '');
  }, [open, hosts, getValues, setValue]);

  function handleClose() {
    reset({ stackName: '', host: hosts[0] ?? '', autoDeploy: false });
    onClose();
  }

  function shownField(field: string | null): CreateStackField | null {
    if (field === 'stackName' || field === 'autoDeploy') return field;
    if (field === 'host' && showsHost) return field;
    return null;
  }

  const handleSubmit = form.handleSubmit(async (input) => {
    if (busy || hosts.length === 0) return;
    const refusal = await onSubmit(input);
    if (!refusal) return;
    setError(shownField(refusal.field) ?? 'root.server', { type: 'server', message: refusal.message });
  });

  return (
    <Dialog open={open} busy={busy} onOpenChange={(isOpen) => { if (!isOpen) handleClose(); }}>
      <DialogContent>
        <DialogTitle>Create Stack</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void handleSubmit(event); }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            {hosts.length === 0 && (
              <Alert variant="info" role="status">
                <AlertDescription>{NO_HOSTS_MESSAGE}</AlertDescription>
              </Alert>
            )}
            {errors.root?.server && (
              <Alert variant="error">
                <AlertDescription>{errors.root.server.message}</AlertDescription>
              </Alert>
            )}
            <Field id="stack-name" label="Stack Name" error={errors.stackName?.message} hint="e.g. my-app or my_stack">
              {(fieldControl) => <Input {...fieldControl} autoFocus disabled={busy} {...form.register('stackName')} />}
            </Field>
            {showsHost && (
              <Field id="target-host" label="Target Host" error={errors.host?.message}>
                {(fieldControl) => (
                  <Controller
                    name="host"
                    control={control}
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={(value) => { if (value) field.onChange(value); }}
                        disabled={busy}
                      >
                        <SelectTrigger {...fieldControl} ref={field.ref} onBlur={field.onBlur}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {hosts.map((h) => (
                            <SelectItem key={h} value={h}>
                              {h}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                )}
              </Field>
            )}
            <Field id="deploy-mode" label="Deploy Mode" error={errors.autoDeploy?.message}>
              {(fieldControl) => (
                <Controller
                  name="autoDeploy"
                  control={control}
                  render={({ field }) => (
                    <RadioGroup
                      {...fieldControl}
                      aria-labelledby="deploy-mode-label"
                      value={field.value ? 'auto' : 'manual'}
                      onValueChange={(value) => field.onChange(value === 'auto')}
                      disabled={busy}
                    >
                      <Label className="flex items-center gap-3 cursor-pointer" htmlFor="deploy-auto">
                        <RadioGroupItem id="deploy-auto" value="auto" ref={field.value ? field.ref : undefined} />
                        <span>
                          <span className="text-sm font-medium">Auto</span>
                          <span className="ml-2 text-xs opacity-70">Deploy on every git push</span>
                        </span>
                      </Label>
                      <Label className="flex items-center gap-3 cursor-pointer" htmlFor="deploy-manual">
                        <RadioGroupItem id="deploy-manual" value="manual" ref={field.value ? undefined : field.ref} />
                        <span>
                          <span className="text-sm font-medium">Manual</span>
                          <span className="ml-2 text-xs opacity-70">Deploy only when triggered manually</span>
                        </span>
                      </Label>
                    </RadioGroup>
                  )}
                />
              )}
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" className="shrink-0 text-foreground" onClick={handleClose}>
              Cancel
            </Button>
            <Button type="submit" className="shrink-0" disabled={hosts.length === 0}>
              Create Stack
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
