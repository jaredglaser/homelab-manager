import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import StacksOverview from '@/components/stacks/StacksOverview'
import StacksRepositoryMissing from '@/components/stacks/StacksRepositoryMissing'
import { StackListContext } from '@/components/stacks/stacks-context'
import { listStacks, listManagedHostNames } from '@/data/stacks/functions'
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { isStacksRepositoryMissing } from '@/lib/errors/server-fn-error-copy'
import { Spinner } from '@/components/ui/spinner';

export const Route = createFileRoute('/stacks/')({
  ssr: false,
  component: StacksList,
})

const HOST_NAMES_QUERY_KEY = ['managed-host-names']

function StacksList() {
  const stacks = useQuery({
    queryKey: STACKS_QUERY_KEY,
    queryFn: () => listStacks(),
  })

  const hosts = useQuery({
    queryKey: HOST_NAMES_QUERY_KEY,
    queryFn: () => listManagedHostNames(),
  })

  if (isStacksRepositoryMissing(stacks.error)) {
    return <StacksRepositoryMissing isChecking={stacks.isFetching} onCheckAgain={() => { void stacks.refetch() }} />
  }

  const failed = [stacks, hosts].find((query) => query.isLoadingError)
  if (failed?.error) {
    return (
      <div className="flex items-center justify-center h-64">
        <p className="text-sm text-destructive">
          Failed to load stacks: {failed.error.message}
        </p>
      </div>
    )
  }

  if (!stacks.data || !hosts.data) {
    return (
      <div className="flex items-center justify-center h-64 gap-2">
        <Spinner className="size-4" />
        <p className="text-sm opacity-70">Loading stacks...</p>
      </div>
    )
  }

  return (
    <StackListContext value={{ stacks: stacks.data, hosts: hosts.data, isLoading: false }}>
      <StacksOverview />
    </StackListContext>
  )
}
