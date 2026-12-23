import { expect, test } from 'bun:test';
import { TaggedServerError } from '@/lib/errors/tagged-server-error';
import { queryClient } from '@/lib/query-client';

const retry = queryClient.getDefaultOptions().queries?.retry as (failures: number, err: Error) => boolean;

test('shows a tagged refusal at once and retries any other failure three times', () => {
  expect(retry(0, new TaggedServerError('stacks_repository_missing', 'refused'))).toBe(false);
  expect([0, 1, 2, 3].map((failures) => retry(failures, new Error('timeout')))).toEqual([true, true, true, false]);
});
