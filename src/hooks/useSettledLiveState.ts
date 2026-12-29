import { useSyncExternalStore } from 'react';
import { muxConnection } from '@/lib/mux/mux-connection';
import type { LiveState } from '@/lib/mux/live-state';

/** The state of the live connection, or null while it has not held for 10 seconds yet. */
export function useSettledLiveState(): LiveState | null {
  return useSyncExternalStore(muxConnection.live.subscribe, muxConnection.live.getSettled, () => null);
}
