import { queryOptions } from '@tanstack/react-query'
import { listStacks } from '@/data/stacks/functions'
import { STACKS_QUERY_KEY } from '@/lib/constants/stacks-keys'
import { isStacksRepositoryMissing } from '@/lib/errors/server-fn-error-copy'
import { retryUnlessRefused } from '@/lib/errors/tagged-server-error'

/** A missing repository replaces the cached list. As an error beside it, a later failure would bring the old list back. */
export const loadStacks = () => listStacks().catch((err: unknown) => {
  if (isStacksRepositoryMissing(err)) return err
  throw err
})

export const stacksQuery = queryOptions({
  queryKey: STACKS_QUERY_KEY,
  queryFn: loadStacks,
  retry: retryUnlessRefused,
})
