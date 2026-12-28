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
  /** Shown under the description and scrolls with it. */
  children?: ReactNode;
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
  children,
  error,
  confirmLabel,
  cancelLabel = 'Cancel',
  busy,
  yieldToOtherModals,
  onConfirm,
  onClose,
}: Readonly<ConfirmDialogProps>) {
  const [shown, setShown] = useState({ title, description, children, error, confirmLabel });
  if (open && (shown.title !== title || shown.description !== description || shown.children !== children || shown.error !== error || shown.confirmLabel !== confirmLabel)) {
    setShown({ title, description, children, error, confirmLabel });
  }

  return (
    <AlertDialog open={open} busy={busy} yieldToOtherModals={yieldToOtherModals} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent ref={ref}>
        <AlertDialogTitle>{shown.title}</AlertDialogTitle>
        {shown.children ? (
          <div className="min-h-0 overflow-y-auto">
            <AlertDialogDescription>{shown.description}</AlertDialogDescription>
            <div className="px-6 pb-5">{shown.children}</div>
          </div>
        ) : (
          <AlertDialogDescription>{shown.description}</AlertDialogDescription>
        )}
        {shown.error && (
          <Alert variant="error" className="mx-6 mb-5 w-auto">
            <AlertDescription>{shown.error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <Button variant="neutral" onClick={onClose}>{cancelLabel}</Button>
          <Button
            variant="destructive"
            focusableWhenDisabled
            onClick={() => { if (open) onConfirm(); }}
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
