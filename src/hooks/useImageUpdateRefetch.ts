import { useCallback, useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMuxChannel } from '@/lib/mux/use-mux-channel';
import { imageUpdatesChannel } from '@/lib/channels/image-updates';
import { IMAGE_UPDATE_INFO_QUERY_KEY } from '@/lib/constants/stacks-keys';
import type { StackContainer, StackStatusEntry } from '@/types/stacks';

/** The digests each image of a stack runs, as one comparable text per image. */
function digestsByImage(containers: StackContainer[]): Map<string, string> {
  const digests = new Map<string, Set<string>>();
  for (const { image, imageDigest } of containers) {
    const ofImage = digests.get(image) ?? new Set();
    digests.set(image, ofImage.add(imageDigest ?? ''));
  }
  return new Map(Array.from(digests, ([image, ofImage]) => [image, Array.from(ofImage).sort().join(' ')]));
}

export function useImageUpdateRefetch(statusMap: Map<string, StackStatusEntry>): void {
  const queryClient = useQueryClient();
  const seenDigests = useRef(new Map<string, Map<string, string>>());

  const onData = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY] });
  }, [queryClient]);

  useMuxChannel(imageUpdatesChannel, { onData });

  useEffect(() => {
    for (const [key, { host, stack, containers }] of statusMap) {
      if (containers.length === 0) continue;
      const seen = seenDigests.current.get(key);
      const current = digestsByImage(containers);
      // Images without a container right now stay remembered, so stopping and starting a stack loads nothing.
      seenDigests.current.set(key, new Map([...(seen ?? []), ...current]));
      if (seen && Array.from(current).some(([image, digests]) => seen.get(image) !== digests)) {
        void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY, host, stack] });
      }
    }
  }, [statusMap, queryClient]);
}
