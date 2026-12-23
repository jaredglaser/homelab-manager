import { createFileRoute } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import StacksOverview from '@/components/stacks/StacksOverview'
import StacksLoadFailure from '@/components/stacks/StacksLoadFailure'
import { listStacks, listManagedHostNames } from '@/data/stacks/functions'
import { STACK_DRIFT_QUERY_KEY, STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { retryUnlessRefused } from '@/lib/errors/tagged-server-error'
import { Spinner } from '@/components/ui/spinner';

export const Route = createFileRoute('/stacks/')({
  ssr: false,
  component: StacksList,
})

const HOST_NAMES_QUERY_KEY = ['managed-host-names']

function StacksList() {
  const queryClient = useQueryClient()
  const stacks = useQuery({
    queryKey: STACKS_QUERY_KEY,
    queryFn: () => listStacks(),
    retry: retryUnlessRefused,
  })

  const hosts = useQuery({
    queryKey: HOST_NAMES_QUERY_KEY,
    queryFn: () => listManagedHostNames(),
  })

  function checkAgain() {
    queryClient.removeQueries({ queryKey: STACK_DRIFT_QUERY_KEY })
    void stacks.refetch()
    void hosts.refetch()
  }

  const error = stacks.error ?? hosts.error
  if (error) {
    return <StacksLoadFailure error={error} isChecking={stacks.isFetching || hosts.isFetching} onCheckAgain={checkAgain} />
  }

  if (!stacks.data || !hosts.data) {
    return (
      <div className="flex items-center justify-center h-64 gap-2">
        <Spinner className="size-4" />
        <p className="text-sm opacity-70">Loading stacks...</p>
      </div>
    )
  }

  return <StacksOverview stacks={stacks.data} hosts={hosts.data} />
}
