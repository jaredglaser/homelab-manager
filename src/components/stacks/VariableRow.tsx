import { useState } from 'react';
import { useFormContext } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Trash2 } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { deleteVariable } from '@/data/stacks/functions';
import { secretFieldName, type StackFormValues } from '@/components/stacks/stack-form';

interface VariableRowProps {
  stackName: string;
  varName: string;
  isReferenced: boolean;
  revealed: boolean;
  onDeleted: () => void;
}

/**
 * One secret row. The value is a field on the shared stack form (registered
 * uncontrolled), so it is always editable without a per-row reveal and its edit
 * state survives tab switches. Masking is driven by the panel-wide `revealed`
 * toggle; saving is the panel's single "Save changes" action. Only delete stays
 * per-row because whether a variable can be removed is per-variable.
 */
export default function VariableRow({ stackName, varName, isReferenced, revealed, onDeleted }: Readonly<VariableRowProps>) {
  const { register } = useFormContext<StackFormValues>();
  const [deleteOpen, setDeleteOpen] = useState(false);

  const deleteMutation = useMutation({
    mutationFn: () => deleteVariable({ data: { stackName, variableName: varName } }),
    onSuccess: () => {
      setDeleteOpen(false);
      onDeleted();
    },
  });

  return (
    <>
      <div className="flex gap-1 max-sm:flex-col sm:items-center sm:gap-2">
        <code className="text-xs font-mono min-w-[100px] opacity-80 max-sm:break-all sm:truncate">
          {varName}
        </code>
        <div className="relative min-w-40 sm:flex-1">
          <Input
            type={revealed ? 'text' : 'password'}
            autoComplete="off"
            placeholder="No value set"
            className="h-9 pr-10 text-xs"
            aria-label={`${varName} value`}
            {...register(secretFieldName(varName))}
          />
          <div className="absolute inset-y-0 right-1 flex items-center">
            <Tooltip disabled={!isReferenced}>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-foreground"
                    onClick={() => { deleteMutation.reset(); setDeleteOpen(true); }}
                    aria-label="Delete variable"
                    disabled={isReferenced || deleteMutation.isPending}
                  />
                }
              >
                <Trash2 size={14} />
              </TooltipTrigger>
              <TooltipContent>Variable still referenced in compose file</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={deleteOpen}
        title="Delete variable"
        description={<>Delete variable <strong>{varName}</strong>? This cannot be undone.</>}
        error={deleteMutation.isError ? 'Failed to delete variable.' : null}
        confirmLabel="Delete"
        busy={deleteMutation.isPending}
        onConfirm={() => deleteMutation.mutate()}
        onClose={() => setDeleteOpen(false)}
      />
    </>
  );
}
