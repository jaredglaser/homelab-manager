import { ConfirmDialog } from '@/components/ui/confirm-dialog';

const CODE = 'font-mono text-xs bg-accent px-1 py-0.5 rounded';

interface RollbackDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  stackName: string;
  commitSha: string;
  composeDirty: boolean;
}

export default function RollbackDialog({ open, onClose, onConfirm, stackName, commitSha, composeDirty }: Readonly<RollbackDialogProps>) {
  return (
    <ConfirmDialog
      open={open}
      title={`Rollback ${stackName}?`}
      description={
        <>
          This puts the compose file of commit <code className={CODE}>{commitSha.slice(0, 7)}</code> back as a new commit and deploys it. The containers are recreated. If you push from your own clone, run <code className={CODE}>git pull</code> first.
        </>
      }
      confirmLabel="Confirm Rollback"
      busy={false}
      onConfirm={onConfirm}
      onClose={onClose}
    >
      {composeDirty && (
        <p className="text-sm text-muted-foreground">
          You have unsaved changes in the Compose tab. They stay there. If you save them, they replace the version you roll back to.
        </p>
      )}
    </ConfirmDialog>
  );
}
