import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import StacksOverview from '@/components/stacks/StacksOverview'
import StacksLoadFailure from '@/components/stacks/StacksLoadFailure'
import { stacksQuery } from '@/components/stacks/stacks-query'
import { listManagedHostNames } from '@/data/stacks/functions'
import { STACK_DRIFT_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { isStacksRepositoryMissing } from '@/lib/errors/server-fn-error-copy'
import { isDatabaseAwayError, retryUnlessRefused } from '@/lib/errors/tagged-server-error'
import { Spinner } from '@/components/ui/spinner';

export const Route = createFileRoute('/stacks/')({
  ssr: false,
  component: StacksList,
})

const HOST_NAMES_QUERY_KEY = ['managed-host-names']

function StacksList() {
  const queryClient = useQueryClient()
  const stacks = useQuery(stacksQuery)

  const hosts = useQuery({
    queryKey: HOST_NAMES_QUERY_KEY,
    queryFn: () => listManagedHostNames(),
    retry: retryUnlessRefused,
  })

  function checkAgain() {
    queryClient.removeQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
    void stacks.refetch()
    void hosts.refetch()
  }

  const list = stacks.data
  const error = isStacksRepositoryMissing(list) ? list : [stacks.failureReason, hosts.failureReason].find(isDatabaseAwayError) ?? stacks.error ?? hosts.error
  const failure = error && (
    <StacksLoadFailure error={error} isChecking={stacks.isFetching || hosts.isFetching} onCheckAgain={checkAgain} />
  )

  if (!list || !hosts.data || isStacksRepositoryMissing(list)) {
    return failure ?? (
      <div className="flex items-center justify-center h-64 gap-2">
        <Spinner className="size-4" />
        <p className="text-sm opacity-70">Loading stacks...</p>
      </div>
    )
  }

  return (
    <>
      {failure}
      <StacksOverview stacks={list} hosts={hosts.data} />
    </>
  )
}
