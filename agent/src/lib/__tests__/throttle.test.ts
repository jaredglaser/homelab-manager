import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { throttle } from '../throttle';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

test('runs at once, then once at the end of each interval while it is called', () => {
  const run = mock();
  const call = throttle(run, 500);
  for (let i = 0; i < 100; i++) call();
  expect(run).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(600);
  expect(run).toHaveBeenCalledTimes(2);
  call();
  expect(run).toHaveBeenCalledTimes(2);
  jest.advanceTimersByTime(600);
  expect(run).toHaveBeenCalledTimes(3);
  jest.advanceTimersByTime(600);
  call();
  expect(run).toHaveBeenCalledTimes(4);
});

test('a cancelled call does not run', () => {
  const run = mock();
  const call = throttle(run, 500);
  call();
  call();
  call.cancel();
  jest.advanceTimersByTime(2000);
  expect(run).toHaveBeenCalledTimes(1);
});
