import type { ReactNode } from 'react';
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
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

function ConfirmDialog({ open, title, description, confirmLabel, busy, onConfirm, onClose }: Readonly<ConfirmDialogProps>) {
  return (
    <AlertDialog open={open} busy={busy} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <AlertDialogContent className="max-w-md">
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription className="pb-5">{description}</AlertDialogDescription>
        <AlertDialogFooter>
          <Button variant="ghost" className="text-foreground" onClick={onClose}>Cancel</Button>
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
