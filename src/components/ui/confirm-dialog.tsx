import { useState, type ReactNode, type Ref } from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

interface ConfirmDialogProps {
  ref?: Ref<HTMLDivElement>;
  open: boolean;
  title: string;
  description: ReactNode;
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
        <AlertDialogFooter>
          <Button variant="neutral" onClick={onClose}>{cancelLabel}</Button>
          <Button variant="destructive" onClick={onConfirm}>
            {busy && <Spinner className="size-4" />}
            {shown.confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export { ConfirmDialog };
