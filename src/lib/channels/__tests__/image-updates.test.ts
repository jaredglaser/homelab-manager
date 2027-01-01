import { describe, expect, it } from 'bun:test';
import { imageUpdatesChannel } from '../image-updates';

describe('imageUpdatesChannel', () => {
  it('parses each event of the broadcast service and rejects a malformed frame', () => {
    const changed = { type: 'updates_changed' as const, stack: 'web', host: 'host1', image: 'redis:7' };
    expect(imageUpdatesChannel.schema.parse(changed)).toEqual(changed);
    expect(imageUpdatesChannel.schema.parse({ type: 'updates_missed' })).toEqual({ type: 'updates_missed' });
    expect(imageUpdatesChannel.schema.safeParse({ type: 'wrong' }).success).toBe(false);
  });
});
