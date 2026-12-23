import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { mockSetInterval, type TimerMock } from '@/lib/test/mock-timers';
import { StatsPollService, type StatsPollServiceDeps } from '../subscription-service';

type LoadRows = NonNullable<StatsPollServiceDeps['loadRows']>;
type PolledRow = Awaited<ReturnType<LoadRows>>[number];

const NOW = Date.UTC(2026, 0, 1);

function sample(entityId: string, time: number): PolledRow {
  return { entityId, time, row: `${entityId}@${time - NOW}` };
}

describe.each(['docker', 'zfs', 'proxmox'] as const)('StatsPollService following each host of %s on its own', (source) => {
  let intervals: TimerMock;
  let service: StatsPollService;
  let loadRows: ReturnType<typeof mock<LoadRows>>;
  let nowSpy: ReturnType<typeof spyOn<DateConstructor, 'now'>>;
  let now: number;
  let table: PolledRow[];
  let received: unknown[][];

  beforeEach(() => {
    intervals = mockSetInterval();
    now = NOW;
    nowSpy = spyOn(Date, 'now').mockImplementation(() => now);
    table = [];
    received = [];
    loadRows = mock<LoadRows>((_source, since, lastRead) =>
      Promise.resolve(table.filter((r) => r.time > since.getTime() && r.time > (lastRead.get(r.entityId) ?? -Infinity))),
    );
    service = new StatsPollService({ loadRows });
  });

  afterEach(async () => {
    await service.stop();
    nowSpy.mockRestore();
    intervals.restore();
  });

  /** Ticks until a poll runs, since a tick during a running poll or a backoff runs none. */
  async function pollOnce(): Promise<void> {
    const before = loadRows.mock.calls.length;
    for (let ticks = 0; loadRows.mock.calls.length === before; ticks++) {
      if (ticks > 20) throw new Error('no poll ran within 20 ticks');
      await intervals.scheduled[0].fn();
    }
  }

  async function subscribeAndReadHistory(): Promise<void> {
    service.subscribe(source, (rows) => received.push(rows));
    await pollOnce();
  }

  /** Runs one poll a second later, with a new row from each host at its own clock. */
  async function pollWith(...rows: PolledRow[]): Promise<unknown[]> {
    now += 1000;
    table.push(...rows);
    const frames = received.length;
    await pollOnce();
    return received.slice(frames).flat();
  }

  it('sends every host its new rows while one clock runs ahead and one behind', async () => {
    const clocks = { ahead: 5000, right: 0, behind: -5000 };
    table = Object.entries(clocks).map(([host, offset]) => sample(host, NOW + offset - 500));
    await subscribeAndReadHistory();

    for (let i = 0; i < 3; i++) {
      const fresh = Object.entries(clocks).map(([host, offset]) => sample(host, now + 1000 + offset - 500));
      expect(await pollWith(...fresh)).toEqual(fresh.map((r) => r.row));
    }
  });

  it('sends no row twice and no history from before the page subscribed', async () => {
    table = [sample('ahead', NOW + 4000), sample('ahead', NOW + 4500), sample('right', NOW - 500)];
    await subscribeAndReadHistory();
    expect(received).toEqual([]);

    const fresh = [sample('ahead', NOW + 5500), sample('right', NOW + 500)];
    expect(await pollWith(...fresh)).toEqual(fresh.map((r) => r.row));
    expect(await pollWith()).toEqual([]);
    expect(received).toHaveLength(1);
  });

  it('sends a row that is stored between the preload of the page and the first poll', async () => {
    const justStored = sample('right', NOW - 50);
    table = [sample('right', NOW - 1050), justStored];
    await subscribeAndReadHistory();
    await pollWith();
    expect(received).toEqual([[justStored.row]]);
  });

  it('sends a row that is stored after the first poll began and before its query ran', async () => {
    const during = sample('right', NOW + 5);
    loadRows.mockImplementationOnce(() => {
      now += 20;
      return Promise.resolve([during]);
    });
    await subscribeAndReadHistory();
    await pollWith();
    expect(received).toEqual([[during.row]]);
  });

  it('sends the rows stored while the first poll fails', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    loadRows.mockImplementationOnce(() => Promise.reject(new Error('db down')));
    await subscribeAndReadHistory();
    const during = [sample('right', NOW + 500), sample('right', NOW + 1500)];
    table.push(...during);
    now += 2000;
    await pollOnce();
    errorSpy.mockRestore();
    expect(received).toEqual([during.map((r) => r.row)]);
  });

  it('sends a row that is stored after a newer row of another host', async () => {
    await subscribeAndReadHistory();
    await pollWith(sample('quick', NOW + 900));
    const late = sample('slow', NOW + 100);
    expect(await pollWith(late)).toEqual([late.row]);
  });

  it('sends the first rows of a host that appears later', async () => {
    table = [sample('ahead', NOW + 5000)];
    await subscribeAndReadHistory();
    const first = sample('new', NOW + 500);
    expect(await pollWith(first)).toEqual([first.row]);
  });

  it('sends a host again after it was silent for longer than the lookback, without its old rows', async () => {
    table = [sample('gone', NOW - 500)];
    await subscribeAndReadHistory();
    for (let i = 0; i < 40; i++) await pollWith();
    expect(loadRows.mock.lastCall?.[2].size).toBe(0);

    const back = sample('gone', now + 500);
    expect(await pollWith(back)).toEqual([back.row]);
    expect(received).toEqual([[back.row]]);
  });

  it('sends a host whose clock is set back once it passes the last row that was sent', async () => {
    table = [sample('h', NOW + 3000)];
    await subscribeAndReadHistory();
    expect(await pollWith(sample('h', NOW + 1000))).toEqual([]);
    await pollWith();
    const passed = sample('h', NOW + 3500);
    expect(await pollWith(passed)).toEqual([passed.row]);
  });

  it('sends the rows stored during an outage longer than the lookback', async () => {
    await subscribeAndReadHistory();
    const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
    loadRows.mockImplementationOnce(() => Promise.reject(new Error('db down')));
    await pollWith();
    errorSpy.mockRestore();
    const during = sample('h', now + 100);
    table.push(during);
    now += 60_000;
    await pollOnce();
    expect(received).toEqual([[during.row]]);
  });
});
