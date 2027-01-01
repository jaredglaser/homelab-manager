import { useEffect, useState } from 'react';
import { deployProgressChannel, type DeployProgress } from '@/lib/channels/deploy-progress';
import { useMuxQuery } from '@/lib/mux/use-mux-channel';

const TICK_MS = 1000;

/**
 * What a running deploy does right now. Null until the server has sent something. Its times go on between two messages, but
 * not without a connection, because a healthy download would then be shown as one that stands still.
 */
export function useDeployProgress(deployId: number): DeployProgress | null {
  const { state, isConnected } = useMuxQuery(deployProgressChannel(deployId), {
    queryKey: ['deploy-progress', deployId],
    initial: null as { progress: DeployProgress; receivedAt: number } | null,
    fold: (_previous, progress) => ({ progress, receivedAt: Date.now() }),
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!isConnected) return;
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, [isConnected]);

  if (!state) return null;
  const { progress, receivedAt } = state;
  const age = Math.max(0, now - receivedAt);
  return {
    ...progress,
    elapsedMs: progress.elapsedMs + age,
    images: progress.images.map((image) => ({ ...image, stillMs: image.stillMs + age })),
    containers: progress.containers.map((container) => ({ ...container, sinceMs: container.sinceMs + age })),
  };
}
