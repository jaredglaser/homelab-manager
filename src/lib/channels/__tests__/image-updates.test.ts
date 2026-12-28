import { describe, expect, it } from 'bun:test';
import { toImageUpdateWireMessage } from '../image-updates';
import { imageUpdatesChannel } from '../image-updates';
import type { ImageUpdateChangedEvent } from '@/lib/stacks/image-update-broadcast-service';

const event: ImageUpdateChangedEvent = {
  stack: 'web',
  host: 'host1',
  image: 'redis:7',
};

describe('toImageUpdateWireMessage', () => {
  it('names the image whose result changed', () => {
    expect(toImageUpdateWireMessage(event)).toEqual({ type: 'updates_changed', stack: 'web', host: 'host1', image: 'redis:7' });
  });
});

describe('imageUpdatesChannel', () => {
  it('parses a valid frame and rejects a malformed one', () => {
    expect(imageUpdatesChannel.schema.safeParse(toImageUpdateWireMessage(event)).success).toBe(true);
    expect(imageUpdatesChannel.schema.safeParse({ type: 'wrong' }).success).toBe(false);
  });
});
