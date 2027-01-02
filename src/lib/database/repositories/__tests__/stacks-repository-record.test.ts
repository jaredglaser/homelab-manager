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

test('remembers the commit from before a push until its deploys are in the queue', async () => {
  let stored: unknown = null;
  const pool = {
    query: (_sql: string, params?: unknown[]) => {
      if (params) [stored] = params;
      return Promise.resolve({ rows: [{ push_base: stored }] });
    },
  } as unknown as Pool;
  const record = new StacksRepositoryRecord(pool);

  expect(await record.getPushBase()).toBeNull();
  await record.setPushBase('abc');
  expect(await record.getPushBase()).toBe('abc');
  await record.setPushBase(null);
  expect(await record.getPushBase()).toBeNull();
});
