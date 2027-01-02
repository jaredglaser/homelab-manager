import { useEffect } from 'react'
import { createFileRoute, Outlet } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useStackStatus } from '@/hooks/useStackStatus'
import { useImageUpdateRefetch } from '@/hooks/useImageUpdateRefetch'
import { StackStatusContext } from '@/components/stacks/stacks-context'
import { STACK_DRIFT_QUERY_KEY, STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'

export const Route = createFileRoute('/stacks')({
  ssr: false,
  component: StacksLayout,
})

function StacksLayout() {
  const queryClient = useQueryClient()
  const { statusMap, deployVersion } = useStackStatus()
  useImageUpdateRefetch()

  // Invalidate stacks list when a deploy completes (replaces 10s polling)
  useEffect(() => {
    if (deployVersion === 0) return;
    void queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY });
    void queryClient.invalidateQueries({ queryKey: STACK_DRIFT_QUERY_KEY });
  }, [deployVersion, queryClient]);

  return (
    <StackStatusContext value={{ statusMap, deployVersion }}>
      <div className="flex-1 min-h-0 flex flex-col overflow-y-auto p-6 has-data-[slot=screen-page]:overflow-visible has-data-[slot=screen-page]:p-0">
        <Outlet />
      </div>
    </StackStatusContext>
  )
}
