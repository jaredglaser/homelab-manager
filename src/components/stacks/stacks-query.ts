import { queryOptions } from '@tanstack/react-query'
import { listStacks } from '@/data/stacks/functions'
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { retryUnlessRefused } from '@/lib/errors/tagged-server-error'

export const stacksQuery = queryOptions({
  queryKey: STACKS_QUERY_KEY,
  queryFn: () => listStacks(),
  retry: retryUnlessRefused,
})
