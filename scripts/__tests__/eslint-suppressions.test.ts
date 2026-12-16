import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');

describe('eslint-suppressions.json', () => {
  // lint:prune only revisits files ESLint lints, so an entry for a moved or deleted file stays forever
  // and hands its allowance to any file later created at that path.
  test('names only files that exist', () => {
    const record = JSON.parse(readFileSync(join(root, 'eslint-suppressions.json'), 'utf-8')) as Record<string, unknown>;
    const missing = Object.keys(record).filter((path) => !existsSync(join(root, path)));
    expect(missing, 'Rename or delete these keys in eslint-suppressions.json (AGENTS.md#lint-suppressions)').toEqual([]);
  });
});
