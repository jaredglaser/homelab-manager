import { useState, type ReactNode, type Ref } from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

interface ConfirmDialogProps {
  ref?: Ref<HTMLDivElement>;
  open: boolean;
  title: string;
  description?: ReactNode;
  /** Shown under the description and scrolls with it. */
  children?: ReactNode;
  error?: string | null;
  confirmLabel: string;
  cancelLabel?: string;
  busy: boolean;
  /** The action ended and its result stays on screen: the confirm button turns into Close, in place, so it keeps the focus. */
  done?: boolean;
  yieldToOtherModals?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

function ConfirmDialog({
  ref,
  open,
  title,
  description,
  children,
  error,
  confirmLabel,
  cancelLabel = 'Cancel',
  busy,
  done = false,
  yieldToOtherModals,
  onConfirm,
  onClose,
}: Readonly<ConfirmDialogProps>) {
  const [shown, setShown] = useState({ title, description, children, error, confirmLabel, done });
  if (open && (shown.title !== title || shown.description !== description || shown.children !== children || shown.error !== error || shown.confirmLabel !== confirmLabel || shown.done !== done)) {
    setShown({ title, description, children, error, confirmLabel, done });
  }

  return (
    <AlertDialog open={open} busy={busy} yieldToOtherModals={yieldToOtherModals} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent ref={ref}>
        <AlertDialogTitle>{shown.title}</AlertDialogTitle>
        {shown.children ? (
          <div className="min-h-0 overflow-y-auto">
            <AlertDialogDescription aria-live="polite">{shown.description}</AlertDialogDescription>
            <div className="px-6 pb-5">{shown.children}</div>
          </div>
        ) : (
          shown.description && <AlertDialogDescription>{shown.description}</AlertDialogDescription>
        )}
        {shown.error && (
          <Alert variant="error" className="mx-6 mb-5 w-auto">
            <AlertDescription>{shown.error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          {!shown.done && <Button variant="neutral" onClick={onClose}>{cancelLabel}</Button>}
          <Button
            variant={shown.done ? 'neutral' : 'destructive'}
            focusableWhenDisabled
            onClick={(event) => {
              if (!open) return;
              if (!shown.done) onConfirm();
              // The second click of a double click on the confirm button lands here and would hide the result.
              else if (event.detail <= 1) onClose();
            }}
            onKeyDown={(event) => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); }}
          >
            {busy && <Spinner className="size-4" />}
            {shown.done ? 'Close' : shown.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export { ConfirmDialog };
