import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { HeldSubscribers } from '@/lib/database/held-subscribers';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let errorSpy: ReturnType<typeof spyOn<Console, 'error'>>;

beforeEach(() => {
  errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe('HeldSubscribers', () => {
  it('sends a change at once to a subscriber that waits for no state', () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    subscribers.add((e) => received.push(e), undefined);

    subscribers.send('change');

    expect(received).toEqual(['change']);
  });

  it('sends a waiting subscriber the changes that arrive during the load only after the state', async () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const subscriber = subscribers.add((e) => received.push(e), undefined);
    const load = deferred<string>();

    const sent = subscribers.sendState([subscriber], () => load.promise);
    subscribers.send('change 1');
    subscribers.send('change 2');
    expect(received).toEqual([]);
    load.resolve('state');
    await sent;

    expect(received).toEqual(['state', 'change 1', 'change 2']);
  });

  it('lets the newer load win when an older one settles first', async () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const subscriber = subscribers.add((e) => received.push(e), undefined);
    const older = deferred<string>();
    const newer = deferred<string>();

    const olderSent = subscribers.sendState([subscriber], () => older.promise);
    const newerSent = subscribers.sendState([subscriber], () => newer.promise);
    subscribers.send('change');
    older.resolve('older state');
    await olderSent;
    expect(received).toEqual([]);
    newer.resolve('newer state');
    await newerSent;

    expect(received).toEqual(['newer state', 'change']);
  });

  it('drops an older load that settles after the newer one', async () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const subscriber = subscribers.add((e) => received.push(e), undefined);
    const older = deferred<string>();
    const newer = deferred<string>();

    const olderSent = subscribers.sendState([subscriber], () => older.promise);
    const newerSent = subscribers.sendState([subscriber], () => newer.promise);
    newer.resolve('newer state');
    await newerSent;
    older.resolve('older state');
    await olderSent;

    expect(received).toEqual(['newer state']);
  });

  it('releases the held changes without a state when the load fails, then rejects', async () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const subscriber = subscribers.add((e) => received.push(e), undefined);
    const load = deferred<string>();

    const sent = subscribers.sendState([subscriber], () => load.promise);
    subscribers.send('change');
    load.reject(new Error('timeout exceeded when trying to connect'));

    await expect(sent).rejects.toThrow('timeout exceeded when trying to connect');
    expect(received).toEqual(['change']);
    subscribers.send('later');
    expect(received).toEqual(['change', 'later']);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('sends nothing to a subscriber that left before its load settled', async () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const subscriber = subscribers.add((e) => received.push(e), undefined);
    const load = deferred<string>();

    const sent = subscribers.sendState([subscriber], () => load.promise);
    subscribers.send('change');
    subscribers.delete(subscriber);
    load.resolve('state');
    await sent;

    expect(received).toEqual([]);
    expect(subscribers.size).toBe(0);
  });

  it('keeps a callback added again when the earlier subscriber for it is deleted', () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    const callback = (e: string) => received.push(e);
    const earlier = subscribers.add(callback, undefined);
    subscribers.add(callback, undefined);

    subscribers.delete(earlier);
    subscribers.send('change');

    expect(received).toEqual(['change']);
  });

  it('sends a change only to the subscribers the filter picks', () => {
    const subscribers = new HeldSubscribers<string, number>('Test');
    const one: string[] = [];
    const two: string[] = [];
    subscribers.add((e) => one.push(e), 1);
    subscribers.add((e) => two.push(e), 2);

    subscribers.send('for 2', (subscriber) => subscriber.meta === 2);

    expect(one).toEqual([]);
    expect(two).toEqual(['for 2']);
  });

  it('keeps sending to the other subscribers when one callback throws', () => {
    const subscribers = new HeldSubscribers<string>('Test');
    const received: string[] = [];
    subscribers.add(() => {
      throw new Error('boom');
    }, undefined);
    subscribers.add((e) => received.push(e), undefined);

    subscribers.send('change');

    expect(received).toEqual(['change']);
    expect(errorSpy.mock.calls[0][0]).toBe('[Test] Subscriber callback failed:');
  });
});
