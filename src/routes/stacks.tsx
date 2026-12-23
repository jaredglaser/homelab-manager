import { useEffect } from 'react'
import { createFileRoute, Outlet } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { useStackStatus } from '@/hooks/useStackStatus'
import { useImageUpdateAlerts } from '@/hooks/useImageUpdateAlerts'
import { StackStatusContext } from '@/components/stacks/stacks-context'
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'

export const Route = createFileRoute('/stacks')({
  ssr: false,
  component: StacksLayout,
})

function StacksLayout() {
  const queryClient = useQueryClient()
  const { statusMap, deployVersion } = useStackStatus()
  useImageUpdateAlerts()

  // Invalidate stacks list when a deploy completes (replaces 10s polling)
  useEffect(() => {
    if (deployVersion === 0) return;
    queryClient.invalidateQueries({ queryKey: STACKS_QUERY_KEY });
  }, [deployVersion, queryClient]);

  // Renders the page whatever the list query does: hiding it would unmount an open editor and drop unsaved text.
  return (
    <StackStatusContext value={{ statusMap, deployVersion }}>
      <div className="flex-1 min-h-0 flex flex-col p-6">
        <Outlet />
      </div>
    </StackStatusContext>
  )
}
