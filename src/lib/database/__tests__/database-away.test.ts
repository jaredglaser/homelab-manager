import { describe, expect, test } from 'bun:test';
import { isDatabaseAway, tagDatabaseAway } from '@/lib/database/database-away';
import { NO_ANSWER_CODE } from '@/lib/database/query-time-limit';

const withCode = (code: string) => Object.assign(new Error('failed'), { code });
const errorOf = (work: Promise<unknown>) => work.then(() => 'no error', (err: unknown) => err);

describe('isDatabaseAway', () => {
  test.each([
    withCode(NO_ANSWER_CODE),
    withCode('ECONNREFUSED'),
    withCode('ENOTFOUND'),
    withCode('57P01'),
    withCode('53300'),
    withCode('08006'),
    new Error('Connection terminated unexpectedly'),
    new Error('Connection terminated due to connection timeout'),
    new Error('timeout exceeded when trying to connect'),
  ])('is true when no database could be reached: %p', (err) => {
    expect(isDatabaseAway(err)).toBe(true);
  });

  test.each([withCode('23505'), withCode('42P01'), withCode('57014'), withCode('53100'), new Error('value too long'), 'ECONNREFUSED', null])(
    'is false when the database answered or the error is another one: %p',
    (err) => {
      expect(isDatabaseAway(err)).toBe(false);
    },
  );
});

test('tagDatabaseAway tells the browser that the database is away, and passes every other error and the result on', async () => {
  const refused = withCode('42P01');

  expect(await errorOf(tagDatabaseAway(() => Promise.reject(withCode('ECONNREFUSED'))))).toMatchObject({ code: 'database_away' });
  expect(await errorOf(tagDatabaseAway(() => Promise.reject(refused)))).toBe(refused);
  expect(await tagDatabaseAway(() => Promise.resolve('rows'))).toBe('rows');
});
