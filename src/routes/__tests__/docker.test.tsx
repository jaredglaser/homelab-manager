import { expect, test } from 'bun:test';
import type * as DockerFunctions from '@/data/docker/functions';
import { mockModule } from '@/lib/test/mock-module';

mockModule<typeof DockerFunctions>('@/data/docker/functions', (real) => ({
  ...real,
  getDockerEntityIcons: () => Promise.reject(new Error('database is down')),
}));

const { Route } = await import('@/routes/docker');

test('opens the Docker page when the container icons cannot be loaded', async () => {
  const load = Route.options.loader as unknown as () => Promise<unknown>;

  expect(await load()).toBeUndefined();
});
