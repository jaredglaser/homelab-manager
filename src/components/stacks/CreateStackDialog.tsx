import { useEffect } from 'react';
import { useForm, useWatch } from 'react-hook-form';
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

interface CreateStackDialogProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (input: CreateStackInput) => void;
  hosts: string[];
  isLoading: boolean;
  error?: ServerFailureCopy | null;
}

export default function CreateStackDialog({
  open,
  onClose,
  onSubmit,
  hosts,
  isLoading,
  error,
}: CreateStackDialogProps) {
  const form = useForm<CreateStackInput>({
    mode: 'onTouched',
    defaultValues: { stackName: '', host: hosts[0] ?? '', autoDeploy: false },
    resolver: zodResolver(createStackFormSchema),
  });
  const { control, reset, setValue, getValues, setError } = form;
  const host = useWatch({ control, name: 'host' });
  const autoDeploy = useWatch({ control, name: 'autoDeploy' });
  const nameError = form.formState.errors.stackName?.message;

  useEffect(() => {
    if (open) reset({ stackName: '', host: hosts[0] ?? '', autoDeploy: false });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (error?.field === 'stackName') setError('stackName', { type: 'server', message: error.message }, { shouldFocus: true });
  }, [error, setError]);

  // Reconcile host selection when the available hosts list changes (e.g., background refresh)
  useEffect(() => {
    if (!open) return;
    if (!hosts.includes(getValues('host'))) setValue('host', hosts[0] ?? '');
  }, [open, hosts, getValues, setValue]);

  function handleClose() {
    reset({ stackName: '', host: hosts[0] ?? '', autoDeploy: false });
    onClose();
  }

  const handleSubmit = form.handleSubmit((input) => {
    if (isLoading || hosts.length === 0) return;
    onSubmit(input);
  });

  return (
    <Dialog open={open} busy={isLoading} onOpenChange={(isOpen) => { if (!isOpen) handleClose(); }}>
      <DialogContent>
        <DialogTitle>Create Stack</DialogTitle>
        <form noValidate className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { void handleSubmit(event); }}>
          <DialogBody className="flex flex-col gap-4 pt-1">
            {hosts.length === 0 && (
              <Alert variant="info">
                <AlertDescription>{NO_HOSTS_MESSAGE}</AlertDescription>
              </Alert>
            )}
            {error && error.field !== 'stackName' && (
              <Alert variant="error">
                <AlertDescription>{error.message}</AlertDescription>
              </Alert>
            )}
            <Field id="stack-name" label="Stack Name" error={nameError} hint="e.g. my-app or my_stack">
              {(control) => <Input {...control} autoFocus disabled={isLoading} {...form.register('stackName')} />}
            </Field>
            {hosts.length > 1 && (
              <div className="flex flex-col gap-1">
                <Label htmlFor="target-host" className="text-sm mb-1">Target Host</Label>
                <Select
                  value={host}
                  onValueChange={(value) => { if (value) setValue('host', value, { shouldDirty: true, shouldTouch: true, shouldValidate: true }); }}
                  disabled={isLoading}
                >
                  <SelectTrigger id="target-host">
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
              </div>
            )}
            <div className="flex flex-col gap-1">
              <Label className="text-sm mb-1">Deploy Mode</Label>
              <RadioGroup
                value={autoDeploy ? 'auto' : 'manual'}
                onValueChange={(value) => setValue('autoDeploy', value === 'auto', { shouldDirty: true })}
                disabled={isLoading}
              >
                <Label className="flex items-center gap-3 cursor-pointer" htmlFor="deploy-auto">
                  <RadioGroupItem id="deploy-auto" value="auto" />
                  <span>
                    <span className="text-sm font-medium">Auto</span>
                    <span className="ml-2 text-xs opacity-70">Deploy on every git push</span>
                  </span>
                </Label>
                <Label className="flex items-center gap-3 cursor-pointer" htmlFor="deploy-manual">
                  <RadioGroupItem id="deploy-manual" value="manual" />
                  <span>
                    <span className="text-sm font-medium">Manual</span>
                    <span className="ml-2 text-xs opacity-70">Deploy only when triggered manually</span>
                  </span>
                </Label>
              </RadioGroup>
            </div>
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
