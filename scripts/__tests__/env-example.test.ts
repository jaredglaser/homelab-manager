import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderEnvExample } from '../env-example';

test('.env.example is what `bun run env:example` writes', () => {
  expect(readFileSync(join(import.meta.dir, '..', '..', '.env.example'), 'utf-8')).toBe(renderEnvExample());
});
