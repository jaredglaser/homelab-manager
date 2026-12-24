import { ConfirmDialog } from '@/components/ui/confirm-dialog';

interface RollbackDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  stackName: string;
  commitSha: string;
}

export default function RollbackDialog({ open, onClose, onConfirm, stackName, commitSha }: Readonly<RollbackDialogProps>) {
  return (
    <ConfirmDialog
      open={open}
      title={`Rollback ${stackName}?`}
      description={
        <>
          This will redeploy commit <code className="font-mono text-xs bg-accent px-1 py-0.5 rounded">{commitSha}</code>. Containers will be recreated with the previous compose configuration.
        </>
      }
      confirmLabel="Confirm Rollback"
      busy={false}
      onConfirm={onConfirm}
      onClose={onClose}
    />
  );
}
