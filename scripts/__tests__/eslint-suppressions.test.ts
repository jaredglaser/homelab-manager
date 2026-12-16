import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..', '..');

describe('eslint-suppressions.json', () => {
  // bun run lint passes on an entry for a missing file, so nothing prompts a prune before a file re-created there inherits it.
  test('names only files that exist', () => {
    const record = JSON.parse(readFileSync(join(root, 'eslint-suppressions.json'), 'utf-8')) as Record<string, unknown>;
    const missing = Object.keys(record).filter((path) => !existsSync(join(root, path)));
    expect(missing, "These files are gone. Run bun run lint:prune to drop the keys of deleted files, and rename a moved file's key by hand (AGENTS.md#lint-suppressions)").toEqual([]);
  });
});
