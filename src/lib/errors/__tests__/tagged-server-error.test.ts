import { expect, test } from 'bun:test';
import { retryUnlessRefused, TaggedServerError } from '../tagged-server-error';

test('retries a failed load three times and a refusal never', () => {
  expect(retryUnlessRefused(0, new TaggedServerError('stacks_repository_missing', 'refused'))).toBe(false);
  expect([0, 1, 2, 3].map((failures) => retryUnlessRefused(failures, new Error('timeout')))).toEqual([true, true, true, false]);
});

test('retries a load for as long as the database is away', () => {
  expect(retryUnlessRefused(100, new TaggedServerError('database_away', 'away'))).toBe(true);
});
