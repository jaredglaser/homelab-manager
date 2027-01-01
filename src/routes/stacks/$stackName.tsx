import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import StackEditorForm from '@/components/stacks/StackEditorForm'
import StacksLoadFailure from '@/components/stacks/StacksLoadFailure'
import { getStackDetail } from '@/data/stacks/functions'
import { STACK_DRIFT_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { isDatabaseAwayError, retryUnlessRefused } from '@/lib/errors/tagged-server-error'
import { Spinner } from '@/components/ui/spinner';

export const Route = createFileRoute('/stacks/$stackName')({
  ssr: false,
  component: StackEditorView,
})

function StackEditorView() {
  const { stackName } = Route.useParams()

  const queryClient = useQueryClient()

  const { data: detail, isLoading, isFetching, error, failureReason, refetch } = useQuery({
    queryKey: ['stack-detail', stackName],
    queryFn: () => getStackDetail({ data: { stackName } }),
    retry: retryUnlessRefused,
  })

  const databaseAway = isDatabaseAwayError(failureReason) ? failureReason : null
  if (isLoading && !databaseAway) {
    return (
      <div className="flex items-center gap-2 text-sm opacity-70 py-8">
        <Spinner className="size-4" />
        <span>Loading {stackName}...</span>
      </div>
    )
  }

  function checkAgain() {
    void refetch()
    void queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
  }

  const shownError = databaseAway ?? error
  const failure = shownError && <StacksLoadFailure error={shownError} isChecking={isFetching} onCheckAgain={checkAgain} />

  if (!detail) {
    return failure ?? <p className="text-sm opacity-70 py-8">Stack not found in repository.</p>
  }

  // Keyed by stackName so switching stacks mounts a fresh form (clean draft +
  // dirty baselines) instead of carrying the previous stack's edits over.
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {failure && <div className="px-6 pt-6 mobile:px-3 mobile:pt-1">{failure}</div>}
      <StackEditorForm key={stackName} stackName={stackName} detail={detail} />
    </div>
  )
}
