import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMuxChannel } from '@/lib/mux/use-mux-channel';
import { imageUpdatesChannel } from '@/lib/channels/image-updates';
import { IMAGE_UPDATE_INFO_QUERY_KEY } from '@/lib/constants/stacks-keys';

export function useImageUpdateRefetch(): void {
  const queryClient = useQueryClient();

  const onData = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...IMAGE_UPDATE_INFO_QUERY_KEY] });
  }, [queryClient]);

  useMuxChannel(imageUpdatesChannel, { onData });
}
