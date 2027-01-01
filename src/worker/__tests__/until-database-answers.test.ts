import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mockSetTimeout, type TimerMock } from '@/lib/test/mock-timers';
import { untilDatabaseAnswers } from '../until-database-answers';

const withCode = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('untilDatabaseAnswers', () => {
  let timers: TimerMock;
  let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;
  let infoSpy: ReturnType<typeof spyOn<Console, 'info'>>;

  beforeEach(() => {
    timers = mockSetTimeout({ fireImmediately: true });
    errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    infoSpy = spyOn(console, 'info').mockImplementation(() => undefined);
  });

  afterEach(() => {
    timers.restore();
    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it('tries again at least every 5 seconds until the database answers, with one line for each try and one at the end', async () => {
    const failures = [
      withCode('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.2:5432'),
      withCode('57P03', 'the database system is starting up'),
      withCode('ENOTFOUND', 'getaddrinfo ENOTFOUND postgres'),
      new Error('Connection terminated unexpectedly'),
      new Error('timeout exceeded when trying to connect'),
    ];
    const left = [...failures];

    const result = await untilDatabaseAnswers(() => {
      const failure = left.shift();
      return failure ? Promise.reject(failure) : Promise.resolve('connected');
    });

    expect(result).toBe('connected');
    expect(timers.delays).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(errorSpy).toHaveBeenCalledTimes(failures.length);
    failures.forEach((failure, i) => {
      expect(errorSpy.mock.calls[i]).toEqual([expect.stringContaining(failure.message)]);
    });
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it('logs nothing when the database answers at once', async () => {
    expect(await untilDatabaseAnswers(() => Promise.resolve(1))).toBe(1);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['a wrong password', withCode('28P01', 'password authentication failed for user "homelab"')],
    ['a migration that fails', withCode('42601', 'syntax error at or near "CREAT"')],
    ['a missing master key', new Error('No master key is set')],
  ])('throws %s at once, because waiting cannot fix it', async (_what, failure) => {
    let tries = 0;
    const result = await untilDatabaseAnswers(() => {
      tries++;
      return Promise.reject(failure);
    }).catch((err: unknown) => err);

    expect(result).toBe(failure);
    expect(tries).toBe(1);
    expect(timers.delays).toEqual([]);
  });
});
