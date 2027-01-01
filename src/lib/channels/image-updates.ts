import { z } from 'zod';
import { IMAGE_UPDATES_TOPIC } from '@/lib/mux/protocol';
import type { MuxChannel } from '@/lib/mux/use-mux-channel';

const zImageUpdateWireMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('updates_changed'),
    stack: z.string(),
    host: z.string(),
    image: z.string(),
  }),
  z.object({ type: z.literal('updates_missed') }),
]);

export type ImageUpdateWireMessage = z.infer<typeof zImageUpdateWireMessage>;

export const imageUpdatesChannel: MuxChannel<typeof zImageUpdateWireMessage, ImageUpdateWireMessage> = {
  topic: IMAGE_UPDATES_TOPIC,
  schema: zImageUpdateWireMessage,
};
