import { useEffect } from 'react';
import { SESSION_QUERY_KEY } from '@/hooks/useAuth';
import { muxConnection } from '@/lib/mux/mux-connection';
import { queryClient } from '@/lib/query-client';

/** Checks the session again when the server refuses the live connection for having none, so useAuth can lead to the sign-in page. */
export function useSessionCheckOnRefusal(): void {
  useEffect(
    () => muxConnection.subscribeSessionRefused(() => {
      void queryClient.refetchQueries({ queryKey: SESSION_QUERY_KEY }, { cancelRefetch: false });
    }),
    [],
  );
}
