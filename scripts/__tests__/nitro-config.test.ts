import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { createNitro } from 'nitro/builder';

const root = join(import.meta.dir, '..', '..');

test('the build takes the routes from server/ and none of the test files beside them', async () => {
  const nitro = await createNitro({ rootDir: root, dev: false });
  const files = [...nitro.scannedHandlers.map(({ handler }) => handler), ...nitro.options.plugins];
  await nitro.close();

  expect(files).toContain(join(root, 'server/routes/api/mux.ts'));
  expect(files.filter((file) => file.includes('__tests__'))).toEqual([]);
});
