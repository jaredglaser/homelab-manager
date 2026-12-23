import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { mockSetInterval, type TimerMock } from '@/lib/test/mock-timers';
import { StatsPollService, type StatsSource } from '../subscription-service';

function statsRow(time: number) {
  return { entityId: 'h', time, row: { time } };
}

describe('StatsPollService', () => {
  let intervals: TimerMock;
  let errorSpy: ReturnType<typeof spyOn>;
  let loadRows: ReturnType<typeof mock>;
  let service: StatsPollService;

  beforeEach(() => {
    intervals = mockSetInterval();
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    loadRows = mock(async (_source: StatsSource, _since: Date) => []);
    service = new StatsPollService({ loadRows });
  });

  afterEach(async () => {
    await service.stop();
    errorSpy.mockRestore();
    intervals.restore();
  });

  it('asks for the rows of the source from 30 seconds back', () => {
    service.subscribe('docker', () => {});

    expect(loadRows).toHaveBeenCalledTimes(1);
    const [source, since] = loadRows.mock.calls[0] as [StatsSource, Date];
    expect(source).toBe('docker');
    expect(Date.now() - since.getTime()).toBeGreaterThanOrEqual(30_000);
    expect(Date.now() - since.getTime()).toBeLessThan(35_000);
  });

  it('skips a tick while the previous poll for the source is still in flight', async () => {
    let resolveQuery: (rows: never[]) => void = () => {};
    loadRows.mockImplementationOnce(
      () => new Promise<never[]>((resolve) => { resolveQuery = resolve; }),
    );

    service.subscribe('docker', () => {});
    const tick = intervals.scheduled[0].fn;

    await tick();
    expect(loadRows).toHaveBeenCalledTimes(1);

    resolveQuery([]);
    await ticksUntilNextPoll(tick, loadRows);
    expect(loadRows).toHaveBeenCalledTimes(2);
  });

  it('sends the rows of one poll to every subscriber', async () => {
    const received: unknown[][] = [];
    service.subscribe('docker', (rows) => received.push(rows));
    service.subscribe('docker', (rows) => received.push(rows));
    const time = Date.now();
    loadRows.mockResolvedValueOnce([statsRow(time)]);

    await ticksUntilNextPoll(intervals.scheduled[0].fn, loadRows);

    expect(received).toEqual([[{ time }], [{ time }]]);
  });

  it('does not throw on the healthy path when polling repeatedly', async () => {
    loadRows.mockResolvedValue([]);

    service.subscribe('docker', () => {});
    const tick = intervals.scheduled[0].fn;

    await ticksUntilNextPoll(tick, loadRows);
    await expect(tick()).resolves.toBeUndefined();
    await expect(tick()).resolves.toBeUndefined();

    expect(loadRows).toHaveBeenCalledTimes(4);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('increments consecutiveFailures and fires onError at the threshold when loadRows rejects', async () => {
    let errorFired = 0;
    service.subscribe(
      'docker',
      () => {},
      () => {
        errorFired += 1;
      },
    );

    const tick = intervals.scheduled[0].fn;
    await ticksUntilNextPoll(tick, loadRows);
    loadRows.mockRejectedValue(new Error('db down'));

    // Threshold is 3 consecutive failures; backoff skips ticks, so advance until each poll actually runs.
    await ticksUntilNextPoll(tick, loadRows);
    expect(errorFired).toBe(0);
    await ticksUntilNextPoll(tick, loadRows);
    expect(errorFired).toBe(0);
    await ticksUntilNextPoll(tick, loadRows);
    expect(errorFired).toBe(1);

    // Subsequent failures don't re-fire within the same episode.
    await ticksUntilNextPoll(tick, loadRows);
    expect(errorFired).toBe(1);

    expect(errorSpy).toHaveBeenCalled();
  });

  it('skips ticks with doubling backoff after failures and resets on success', async () => {
    service.subscribe('docker', () => {});
    const tick = intervals.scheduled[0].fn;
    await ticksUntilNextPoll(tick, loadRows);
    loadRows.mockClear();
    loadRows
      .mockRejectedValueOnce(new Error('db down'))
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValue([]);

    // Failure 1: effective spacing doubles to 2s, so 1 tick is skipped.
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(1);
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(1);

    // Failure 2: spacing doubles to 4s, so 3 ticks are skipped.
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(2);
    await tick();
    await tick();
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(2);

    // Next poll succeeds and resets the backoff.
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(3);

    // Healthy again: every tick polls.
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(4);
    await tick();
    expect(loadRows).toHaveBeenCalledTimes(5);
  });

  it('caps the effective poll spacing at 10 ticks while loadRows keeps rejecting', async () => {
    service.subscribe('docker', () => {});
    const tick = intervals.scheduled[0].fn;
    await ticksUntilNextPoll(tick, loadRows);
    loadRows.mockRejectedValue(new Error('db down'));

    const skips: number[] = [];
    for (let poll = 0; poll < 6; poll++) {
      skips.push(await ticksUntilNextPoll(tick, loadRows));
    }

    // Spacing doubles (2s, 4s, 8s) and caps at 10s: at most 9 skipped ticks between polls.
    expect(skips).toEqual([0, 1, 3, 7, 9, 9]);
  });
});

/** Advances ticks until loadRows is invoked again, returning how many ticks were skipped. */
async function ticksUntilNextPoll(
  tick: () => Promise<void> | void,
  loadRows: ReturnType<typeof mock>,
): Promise<number> {
  const before = loadRows.mock.calls.length;
  let skipped = 0;
  while (loadRows.mock.calls.length === before) {
    if (skipped > 20) throw new Error('no poll ran within 20 ticks');
    await tick();
    if (loadRows.mock.calls.length === before) skipped += 1;
  }
  return skipped;
}
