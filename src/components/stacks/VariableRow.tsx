import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Trash2 } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { deleteVariable } from '@/data/stacks/functions';
import { cn } from '@/lib/utils/cn';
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
 *
 * A value with several lines, such as a private key, gets a textarea, because the
 * browser removes line breaks from the text in a one-line input.
 */
export default function VariableRow({ stackName, varName, isReferenced, revealed, onDeleted }: Readonly<VariableRowProps>) {
  const { register, setValue, control } = useFormContext<StackFormValues>();
  const value = useWatch({ control, name: secretFieldName(varName) }) as string | undefined;
  const fieldRef = useRef<HTMLDivElement>(null);
  const [cursorAfterPaste, setCursorAfterPaste] = useState<number | null>(null);
  const [multiline, setMultiline] = useState(false);
  // Never set back to false: swapping the field while the user types would take the focus away.
  if (!multiline && value?.includes('\n')) setMultiline(true);
  const [deleteOpen, setDeleteOpen] = useState(false);

  useEffect(() => {
    if (cursorAfterPaste === null) return;
    const area = fieldRef.current?.querySelector('textarea');
    area?.focus();
    area?.setSelectionRange(cursorAfterPaste, cursorAfterPaste);
  }, [cursorAfterPaste]);

  const deleteMutation = useMutation({
    mutationFn: () => deleteVariable({ data: { stackName, variableName: varName } }),
    onSuccess: () => {
      setDeleteOpen(false);
      onDeleted();
    },
  });

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text/plain').replaceAll('\r\n', '\n');
    if (!pasted.trim().includes('\n')) return;
    event.preventDefault();
    const { value: current, selectionStart, selectionEnd } = event.currentTarget;
    const start = selectionStart ?? current.length;
    const next = current.slice(0, start) + pasted + current.slice(selectionEnd ?? start);
    setValue(secretFieldName(varName), next, { shouldDirty: true });
    setCursorAfterPaste(start + pasted.length);
  }

  const shared = {
    autoComplete: 'off',
    placeholder: 'No value set',
    'aria-label': `${varName} value`,
    ...register(secretFieldName(varName)),
  };

  return (
    <>
      <div className="flex gap-1 max-sm:flex-col sm:items-center sm:gap-2">
        <code className="text-xs font-mono min-w-[100px] opacity-80 max-sm:break-all sm:truncate">
          {varName}
        </code>
        <div ref={fieldRef} className="relative min-w-0 sm:flex-1">
          {multiline ? (
            <Input
              render={<textarea rows={4} spellCheck={false} />}
              className={cn('block h-auto resize-y pr-10 font-mono text-xs', !revealed && '[-webkit-text-security:disc]')}
              {...shared}
            />
          ) : (
            <Input
              type={revealed ? 'text' : 'password'}
              className="h-9 pr-10 text-xs"
              onPaste={handlePaste}
              {...shared}
            />
          )}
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
