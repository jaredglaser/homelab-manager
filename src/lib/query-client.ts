import { QueryClient } from '@tanstack/react-query'

/** Some loads are retried until the database is back, and then the page must not wait up to 30 seconds more, which is the library's default. */
const MAX_RETRY_DELAY_MS = 5_000

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retryDelay: (failures) => Math.min(1000 * 2 ** failures, MAX_RETRY_DELAY_MS) },
    // By default the library holds an action back while the browser is offline and sends it once the network returns.
    // A Remove or Deploy would then run minutes later, when nobody expects it. This makes it fail right away.
    mutations: { networkMode: 'always' },
  },
})
