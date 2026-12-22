import type { ReactNode, Ref } from 'react';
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
  return (
    <AlertDialog open={open} busy={busy} yieldToOtherModals={yieldToOtherModals} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent ref={ref}>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
        <AlertDialogFooter>
          <Button variant="ghost" className="text-foreground" onClick={onClose}>{cancelLabel}</Button>
          <Button variant="destructive" onClick={onConfirm}>
            {busy && <Spinner className="size-4" />}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export { ConfirmDialog };
