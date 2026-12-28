import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ENV_EXAMPLE, renderEnvExample, SELF_HOSTING_GUIDE, withAgentTable } from '../env-example';

test('.env.example is what `bun run env:example` writes', () => {
  expect(readFileSync(ENV_EXAMPLE, 'utf-8')).toBe(renderEnvExample());
});

test('the agent settings table in the self-hosting guide is what `bun run env:example` writes', () => {
  const guide = readFileSync(SELF_HOSTING_GUIDE, 'utf-8');
  expect(guide).toBe(withAgentTable(guide));
});
