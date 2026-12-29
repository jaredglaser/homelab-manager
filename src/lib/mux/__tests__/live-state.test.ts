import { describe, it, expect, beforeEach, afterEach, jest, mock, setSystemTime } from 'bun:test';
import { LiveStateTracker } from '@/lib/mux/live-state';

let tracker: LiveStateTracker;

const seconds = (count: number) => { jest.advanceTimersByTime(count * 1000); };

const setVisibility = (value: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
};

beforeEach(() => {
  jest.useFakeTimers();
  setVisibility('visible');
  tracker = new LiveStateTracker();
});

afterEach(() => {
  tracker.reset();
  Reflect.deleteProperty(document, 'visibilityState');
  jest.useRealTimers();
});

describe('LiveStateTracker', () => {
  it('reports a lost connection after 10 seconds, not earlier, and takes it back at once', () => {
    tracker.setLive();
    tracker.setDown();
    seconds(9);
    expect(tracker.getSettled()).toBeNull();
    seconds(1);
    expect(tracker.getSettled()).toBe('lost');

    tracker.setLive();
    expect(tracker.getSettled()).toBeNull();
  });

  it('counts through repeated failed attempts', () => {
    for (let i = 0; i < 5; i++) {
      tracker.setDown();
      seconds(2);
    }
    expect(tracker.getSettled()).toBe('unreached');
  });

  it('starts again after a connection that came back in between', () => {
    tracker.setLive();
    tracker.setDown();
    seconds(8);
    tracker.setLive();
    tracker.setDown();
    seconds(8);
    expect(tracker.getSettled()).toBeNull();
  });

  it('counts from zero when a laptop wakes up', () => {
    tracker.setLive();
    tracker.setDown();
    seconds(8);
    setSystemTime(new Date(Date.now() + 3_600_000));
    seconds(9);
    expect(tracker.getSettled()).toBeNull();
    seconds(2);
    expect(tracker.getSettled()).toBe('lost');
  });

  it('does not count while the tab is hidden, and keeps what it already reported', () => {
    tracker.setLive();
    tracker.setDown();
    setVisibility('hidden');
    seconds(60);
    expect(tracker.getSettled()).toBeNull();

    setVisibility('visible');
    seconds(10);
    expect(tracker.getSettled()).toBe('lost');
    setVisibility('hidden');
    seconds(60);
    expect(tracker.getSettled()).toBe('lost');
  });

  it('takes back a working connection after a sleep, before the first tick, until a frame came after it', () => {
    tracker.setLive();
    seconds(10);
    expect(tracker.getSettled()).toBe('live');

    setSystemTime(new Date(Date.now() + 41_000));
    expect(tracker.getSettled()).toBeNull();
    seconds(15);
    expect(tracker.getSettled()).toBeNull();
    tracker.setLive();
    seconds(1);
    expect(tracker.getSettled()).toBe('live');
  });

  it('reports silence only when no frame came for 25 seconds', () => {
    const onSilent = mock(() => {});
    tracker = new LiveStateTracker(onSilent);
    tracker.setLive();
    seconds(24);
    tracker.setLive();
    seconds(24);
    expect(onSilent).not.toHaveBeenCalled();
    seconds(1);
    expect(onSilent).toHaveBeenCalledTimes(1);
  });

  it('tells listeners only about changes, until they unsubscribe', () => {
    const listener = mock(() => {});
    const unsubscribe = tracker.subscribe(listener);
    tracker.setDown();
    seconds(30);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    tracker.setLive();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
