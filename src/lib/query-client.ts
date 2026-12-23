import { QueryClient } from '@tanstack/react-query'
import { TaggedServerError } from '@/lib/errors/tagged-server-error'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failures, err) => !(err instanceof TaggedServerError) && failures < 3,
    },
  },
})
