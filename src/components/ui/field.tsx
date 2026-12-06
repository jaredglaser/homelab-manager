import { useEffect, type ReactNode } from 'react';
import { get, type FieldPath, type FieldValues, type UseFormReturn } from 'react-hook-form';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils/cn';

interface FieldControlProps {
  id: string;
  'aria-invalid': boolean;
  'aria-describedby': string | undefined;
}

interface FieldProps {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  /** Replaces the hint. Two lines are reserved either way, so a message that wraps at phone width cannot move a button out from under a click. */
  error?: string;
  className?: string;
  children: (control: FieldControlProps, label: { id: string }) => ReactNode;
}

function FieldError({ id, children }: Readonly<{ id?: string; children: ReactNode }>) {
  return (
    <p id={id} role="alert" data-slot="field-error" className="min-h-8 text-xs text-destructive">
      {children}
    </p>
  );
}

function Field({ id, label, hint, error, className, children }: Readonly<FieldProps>) {
  const messageId = `${id}-message`;
  const labelId = `${id}-label`;
  const hasMessage = Boolean(error) || Boolean(hint);
  return (
    <div data-slot="field" className={cn('flex flex-col gap-1', className)}>
      <Label id={labelId} htmlFor={id}>{label}</Label>
      {children({ id, 'aria-invalid': Boolean(error), 'aria-describedby': hasMessage ? messageId : undefined }, { id: labelId })}
      {error ? (
        <FieldError id={messageId}>{error}</FieldError>
      ) : (
        // Inline code in its taller monospace line box would make a hint line 1px taller than the message that replaces it.
        <p id={hasMessage ? messageId : undefined} data-slot="field-hint" className="min-h-8 text-xs text-muted-foreground [&_code]:leading-none">
          {hint}
        </p>
      )}
    </div>
  );
}

/** Once `busy` is false, focuses the field whose server message was set first (`setError` with type `server`). */
function useFocusRefusedField<T extends FieldValues, O extends FieldValues = T>(form: UseFormReturn<T, unknown, O>, busy: boolean) {
  const { errors } = form.formState;
  const refused = Object.keys(errors).find((name): name is FieldPath<T> => {
    const error: { type?: unknown } | undefined = get(errors, name);
    return error?.type === 'server';
  });
  const { setFocus } = form;
  // A field is disabled while its request runs, so setError cannot focus it: focus has to wait until the request is done.
  useEffect(() => {
    if (!busy && refused) setFocus(refused);
  }, [busy, refused, setFocus]);
}

export { Field, FieldError, useFocusRefusedField };
