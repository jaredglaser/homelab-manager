import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cancelDeploy } from '@/data/stacks/functions';
import { useToast } from '@/hooks/toastAtom';
import { DEPLOY_HISTORY_QUERY_KEY } from '@/lib/constants/stacks-keys';
import { CANCEL_BLOCKED_MESSAGES, CANCEL_FAILED_MESSAGE } from '@/lib/errors/agent-messages';
import { serverFnErrorMessage } from '@/lib/errors/server-fn-error-copy';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import type { StackDeployRecord } from '@/types/stacks';

interface CancelDeployButtonProps {
  record: StackDeployRecord;
}

export default function CancelDeployButton({ record }: Readonly<CancelDeployButtonProps>) {
  const queryClient = useQueryClient();
  const { showToast } = useToast();
  const mutation = useMutation({
    mutationFn: () => cancelDeploy({ data: { deployId: record.id } }),
    onError: (err) => {
      const refused = err instanceof TaggedServerError && err.code === 'cancel_refused';
      showToast(refused ? err.message : serverFnErrorMessage(err, CANCEL_FAILED_MESSAGE), 'error');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: [...DEPLOY_HISTORY_QUERY_KEY, record.stack] }),
  });
  const { cancelState } = record;
  const cancelling = mutation.isPending || cancelState === 'cancelling';
  const canStop = cancelState === undefined || cancelState === 'possible' || cancelState === 'cancelling';

  return (
    <Button
      requires="write"
      size="sm"
      variant="outline"
      className="text-xs h-6 px-2"
      disabledReason={canStop ? undefined : CANCEL_BLOCKED_MESSAGES[cancelState]}
      disabled={cancelling}
      onClick={(e) => {
        e.stopPropagation();
        mutation.mutate();
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {cancelling && <Spinner className="size-3" />}
      Cancel
    </Button>
  );
}
