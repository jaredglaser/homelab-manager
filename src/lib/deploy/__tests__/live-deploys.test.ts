import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import { LiveDeploys, SEND_EVERY_MS, SHOWN_LINES, SILENT_AGENT_MS, type LiveDeploy } from '@/lib/deploy/live-deploys';

const START = { v: 1, runId: 'r', action: 'deploy', stack: 'plex' } as const;
const IMAGE = { name: 'plex:1', state: 'downloading', bytes: 5, totalBytes: 10, fraction: 0.5, stillMs: 70_000 } as const;
const DB = { name: 'db', state: 'waiting_healthy', sinceMs: 1_000 } as const;

const line = (run: LiveDeploy, text: string) => run.onEvent({ event: 'line', data: { seq: 1, stream: 'stdout', text } });
const progress = (run: LiveDeploy) => run.onEvent({ event: 'progress', data: { seq: 1, images: [IMAGE], containers: [DB] } });

let live: LiveDeploys;
let seen: DeployProgress[];
const watch = (deployId = 7) => live.subscribe((message) => { seen.push(message); }, deployId);

beforeEach(() => {
  jest.useFakeTimers();
  live = new LiveDeploys();
  seen = [];
});
afterEach(() => { jest.useRealTimers(); });

describe('LiveDeploys', () => {
  it('gives a page that opens later the state of now, with the time that passed since the last report', () => {
    const run = live.start(7);
    run.onEvent({ event: 'start', data: { ...START, progress: true } });
    run.onEvent({ event: 'phase', data: { seq: 1, phase: 'pull' } });
    progress(run);
    jest.advanceTimersByTime(10_000);
    watch();
    expect(seen).toEqual([{
      phase: 'pull',
      elapsedMs: 10_000,
      agentOutdated: false,
      images: [{ ...IMAGE, stillMs: 80_000 }],
      containers: [{ ...DB, sinceMs: 11_000 }],
      lines: [],
    }]);
  });

  it('follows a deploy that starts after the page opened, and no other one', () => {
    watch();
    live.start(8).onEvent({ event: 'phase', data: { seq: 1, phase: 'up' } });
    expect(seen).toEqual([]);
    live.start(7).onEvent({ event: 'phase', data: { seq: 1, phase: 'up' } });
    expect(seen).toHaveLength(1);
  });

  it('sends thousands of lines as a few messages that hold the newest ones', () => {
    watch();
    const run = live.start(7);
    run.onEvent({ event: 'start', data: START });
    for (let i = 0; i < 5_000; i++) line(run, `line ${i}`);
    jest.advanceTimersByTime(SEND_EVERY_MS * 3);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ agentOutdated: true });
    expect(seen[1].lines).toHaveLength(SHOWN_LINES);
    expect(seen[1].lines.at(-1)).toBe('line 4999');
  });

  it('keeps only the newest line of each layer, image and container', () => {
    watch();
    const run = live.start(7);
    for (const text of ['f34634b0f088 Downloading 1.049MB', 'e01a80e35baa Waiting', ' f34634b0f088 Downloading 2.097MB', 'Container a-db-1 Starting', 'Container a-db-10 Starting', 'Container a-db-1 Started']) line(run, text);
    jest.advanceTimersByTime(SEND_EVERY_MS);
    expect(seen.at(-1)?.lines).toEqual(['f34634b0f088 Downloading 2.097MB', 'e01a80e35baa Waiting', 'Container a-db-1 Started', 'Container a-db-10 Starting']);
  });

  it('cleans control characters out of the lines', () => {
    watch();
    line(live.start(7), '\u001b[31mred\u001b[0m');
    expect(seen[0].lines).toEqual(['red']);
  });

  it('leaves the lines out once the agent reports its progress', () => {
    const run = live.start(7);
    line(run, 'Image plex:1 Pulled');
    progress(run);
    line(run, 'Container db Started');
    watch();
    expect(seen[0].lines).toEqual([]);
  });

  it('takes an agent that does not answer for one that is too old, until it does answer', () => {
    watch();
    const run = live.start(7);
    jest.advanceTimersByTime(SILENT_AGENT_MS * 2);
    expect(seen).toEqual([]);
    run.askAgent();
    jest.advanceTimersByTime(SILENT_AGENT_MS + 100);
    expect(seen.map(({ agentOutdated }) => agentOutdated)).toEqual([true]);
    jest.advanceTimersByTime(SEND_EVERY_MS * 2);
    run.onEvent({ event: 'start', data: { ...START, progress: true } });
    expect(seen.at(-1)?.agentOutdated).toBe(false);
  });

  it('sends nothing more after the end or to a page that left', () => {
    const leave = watch();
    const run = live.start(7);
    run.askAgent();
    line(run, 'a');
    line(run, 'b');
    run.end();
    jest.advanceTimersByTime(SILENT_AGENT_MS * 2);
    expect(seen).toHaveLength(1);
    leave();
    line(live.start(7), 'c');
    expect(seen).toHaveLength(1);
  });

  it('goes on when one page fails', () => {
    const error = spyOn(console, 'error').mockImplementation(() => undefined);
    live.subscribe(mock(() => { throw new Error('gone'); }), 7);
    watch();
    line(live.start(7), 'a');
    expect(seen).toHaveLength(1);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
