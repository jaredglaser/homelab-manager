import { expect, it } from 'bun:test';
import { staleThresholdMs } from '../refresher-config';

it('rows are stale after twice the interval', () => {
  expect(staleThresholdMs({ intervalMs: 60_000 })).toBe(120_000);
});
