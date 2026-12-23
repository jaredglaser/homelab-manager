import { expect, test } from 'bun:test';
import type { Pool } from 'pg';
import { StacksRepositoryRecord } from '../stacks-repository-record';

test('returns null until an ID is recorded and never replaces a recorded one', async () => {
  const queries: [string, unknown[] | undefined][] = [];
  let rows: { id: string }[] = [];
  const pool = {
    query: (sql: string, params?: unknown[]) => {
      queries.push([sql, params]);
      return Promise.resolve({ rows });
    },
  } as unknown as Pool;
  const record = new StacksRepositoryRecord(pool);

  expect(await record.getId()).toBeNull();
  rows = [{ id: 'first' }];
  expect(await record.getId()).toBe('first');

  await record.claim('second');
  expect(queries.at(-1)).toEqual([expect.stringMatching(/^INSERT INTO stacks_repository .* ON CONFLICT DO NOTHING$/), ['second']]);
});
