import { z } from 'zod';
import { IMAGE_UPDATES_TOPIC } from '@/lib/mux/protocol';
import type { MuxChannel } from '@/lib/mux/use-mux-channel';
import type { ImageUpdateChangedEvent } from '@/lib/stacks/image-update-broadcast-service';

const zImageUpdateChanged = z.object({
  type: z.literal('updates_changed'),
  stack: z.string(),
  host: z.string(),
  image: z.string(),
});

export type ImageUpdateWireMessage = z.infer<typeof zImageUpdateChanged>;

export function toImageUpdateWireMessage(event: ImageUpdateChangedEvent): ImageUpdateWireMessage {
  return { type: 'updates_changed', ...event };
}

export const imageUpdatesChannel: MuxChannel<typeof zImageUpdateChanged, ImageUpdateWireMessage> = {
  topic: IMAGE_UPDATES_TOPIC,
  schema: zImageUpdateChanged,
};
