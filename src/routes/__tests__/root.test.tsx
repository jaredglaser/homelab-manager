import { describe, expect, it, mock } from 'bun:test';

// Loading the real shell adds the whole app header to the coverage table and drops line coverage below the gate.
await mock.module('@/components/AppShell', () => ({ default: () => null }));

const { Route } = await import('@/routes/__root');

describe('root document head', () => {
  it('sets a same-origin referrer policy, so a proxy that sends no-referrer does not get every plain-HTTP read refused', async () => {
    const head = await Route.options.head?.({} as never);
    expect(head?.meta).toContainEqual({ name: 'referrer', content: 'same-origin' });
  });
});
