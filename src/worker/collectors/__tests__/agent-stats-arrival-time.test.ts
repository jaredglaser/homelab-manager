import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import type { DatabaseClient } from '@/lib/clients/database-client';
import type { WorkerConfig } from '@/lib/config/worker-config';
import type { ManagedHost } from '@/lib/database/repositories/host-repository';
import { fakePool } from '@/lib/test/fake-pool';
import type { StreamConnector } from '@/lib/test/agent-sse-stream-fixtures';
import { AgentStatsCollector } from '../agent-stats-collector';

const START = Date.UTC(2026, 0, 1);

class OneCycleCollector extends AgentStatsCollector {
  runOnce(): Promise<void> {
    return this.collect();
  }
}

/** Stores the events of one host that arrive a second apart, and returns the stored times in ms from the start. */
async function storedTimes(clockOffsetMs: number): Promise<number[]> {
  const stored: Date[] = [];
  const db = {
    getPool: () => fakePool((sql, params) => {
      if (sql.includes('INSERT INTO docker_stats')) stored.push(...(params as Date[][])[0]);
      return Promise.resolve({ rows: [], rowCount: 0 });
    }),
  } as unknown as DatabaseClient;
  const stream = async function* () {
    for (let second = 0; second < 3; second++) {
      setSystemTime(START + second * 1000);
      yield {
        containerId: 'abc123def456', containerName: 'plex', image: 'plex:1',
        cpuPercent: 1, memoryUsage: 1, memoryLimit: 1, memoryPercent: 1,
        networkRxBytesPerSec: 0, networkTxBytesPerSec: 0, blockReadBytesPerSec: 0, blockWriteBytesPerSec: 0,
        timestamp: new Date(Date.now() + clockOffsetMs).toISOString(),
      };
    }
  } as unknown as StreamConnector;
  const host = { id: 1, name: 'server1', agentUrl: 'http://192.0.2.1:9090' } as ManagedHost;
  const collector = new OneCycleCollector(db, {} as WorkerConfig, host, () => Promise.resolve('token'), new AbortController(), stream);
  await collector.runOnce();
  return stored.map((time) => time.getTime() - START);
}

describe('AgentStatsCollector row times', () => {
  beforeEach(() => {
    setSystemTime(START);
  });

  afterEach(() => {
    setSystemTime();
  });

  it.each([
    ['5 seconds ahead', 5_000],
    ['4 seconds behind', -4_000],
  ])('are the arrival times when the clock of the host is %s', async (_label, offset) => {
    expect(await storedTimes(offset)).toEqual([0, 1000, 2000]);
  });
});
