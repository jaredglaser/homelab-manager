import { QueryClient } from '@tanstack/react-query'

/** Some loads are retried until the database is back, and then the page must not wait up to 30 seconds more, which is the library's default. */
const MAX_RETRY_DELAY_MS = 5_000

export const queryClient = new QueryClient({
  defaultOptions: { queries: { retryDelay: (failures) => Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS) } },
})
