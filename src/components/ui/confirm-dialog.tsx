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
  description: ReactNode;
  error?: string | null;
  confirmLabel: string;
  cancelLabel?: string;
  busy: boolean;
  yieldToOtherModals?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

function ConfirmDialog({
  ref,
  open,
  title,
  description,
  error,
  confirmLabel,
  cancelLabel = 'Cancel',
  busy,
  yieldToOtherModals,
  onConfirm,
  onClose,
}: Readonly<ConfirmDialogProps>) {
  // Kept from the last open render, because callers clear what the text is about while the dialog is still fading out.
  const [shown, setShown] = useState({ title, description, confirmLabel });
  if (open && (shown.title !== title || shown.description !== description || shown.confirmLabel !== confirmLabel)) {
    setShown({ title, description, confirmLabel });
  }

  return (
    <AlertDialog open={open} busy={busy} yieldToOtherModals={yieldToOtherModals} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent ref={ref}>
        <AlertDialogTitle>{shown.title}</AlertDialogTitle>
        <AlertDialogDescription>{shown.description}</AlertDialogDescription>
        {error && (
          <Alert variant="error" className="mx-6 mb-5 w-auto">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <Button variant="neutral" onClick={onClose}>{cancelLabel}</Button>
          {/* Pressing it makes the dialog busy. A natively disabled button would drop focus to the page behind. */}
          <Button
            variant="destructive"
            focusableWhenDisabled
            onClick={() => { if (open) onConfirm(); }}
            // Focus stays here through a failure, so an Enter still held down would run the action again.
            onKeyDown={(event) => { if (event.key === 'Enter' && event.repeat) event.preventDefault(); }}
          >
            {busy && <Spinner className="size-4" />}
            {shown.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export { ConfirmDialog };
