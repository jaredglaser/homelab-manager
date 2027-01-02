import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENV_EXAMPLE, renderEnvExample, ENV_PAGE, withAgentTable } from '../env-example';

test('.env.example is what `bun run env:example` writes', () => {
  expect(readFileSync(ENV_EXAMPLE, 'utf-8')).toBe(renderEnvExample());
});

test('the agent settings table in docs/environment-variables.md is what `bun run env:example` writes', () => {
  const page = readFileSync(ENV_PAGE, 'utf-8');
  expect(page).toBe(withAgentTable(page));
});
