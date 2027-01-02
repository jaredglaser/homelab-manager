import { describe, it, expect, beforeEach, afterEach, spyOn, jest } from 'bun:test';
import { StatsRepository, resolveStatsTier, type NewDockerStat, type NewZFSStat } from '../stats-repository';
import { createMockPool } from '@/lib/test/mock-pool';
import { resetDegradedRowEnums } from '@/lib/database/repositories/row-enum';

const NOW_MS = Date.now();

function cutoffFor(seconds: number): Date {
  return new Date(NOW_MS - seconds * 1000);
}

/** Window of `seconds` ending now, so tier routing sees data that is still on raw. */
function recentWindow(seconds: number): { from: Date; to: Date } {
  return { from: new Date(NOW_MS - seconds * 1000), to: new Date(NOW_MS) };
}

/** Window of `spanSeconds` whose start sits `startAgeSeconds` in the past. */
function pannedWindow(spanSeconds: number, startAgeSeconds: number): { from: Date; to: Date } {
  const fromMs = NOW_MS - startAgeSeconds * 1000;
  return { from: new Date(fromMs), to: new Date(fromMs + spanSeconds * 1000) };
}

describe('StatsRepository', () => {
  let mockPool: ReturnType<typeof createMockPool>;
  let repo: StatsRepository;
  let consoleErrorSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW_MS });
    resetDegradedRowEnums();
    mockPool = createMockPool();
    repo = new StatsRepository(mockPool.pool);
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    consoleErrorSpy.mockRestore();
  });

  describe('insertDockerStats', () => {
    it('should skip insert for empty rows', async () => {
      await repo.insertDockerStats([]);
      expect(mockPool.queries).toHaveLength(0);
    });

    it('should insert rows with correct parameters', async () => {
      const rows = [
        {
          time: new Date('2024-01-01'),
          host: 'host1',
          containerId: 'abc123',
          containerName: 'nginx',
          image: 'nginx:latest',
          cpuPercent: 25.5,
          memoryUsage: 1024,
          memoryLimit: 2048,
          memoryPercent: 50,
          networkRxBytesPerSec: 100,
          networkTxBytesPerSec: 200,
          blockReadBytesPerSec: 300,
          blockWriteBytesPerSec: 400,
        },
      ];

      await repo.insertDockerStats(rows);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('INSERT INTO docker_stats');
      expect(mockPool.queries[0].params[0]).toEqual([new Date('2024-01-01')]);
      expect(mockPool.queries[0].params[1]).toEqual(['host1']);
      expect(mockPool.queries[0].params[2]).toEqual(['abc123']);
    });

    it('should map every camelCase field to its snake_case column position', async () => {
      const rows = [
        {
          time: new Date('2024-01-01'),
          host: 'host1',
          containerId: 'abc123',
          containerName: 'nginx',
          image: 'nginx:latest',
          cpuPercent: 25.5,
          memoryUsage: 1024,
          memoryLimit: 2048,
          memoryPercent: 50,
          networkRxBytesPerSec: 100,
          networkTxBytesPerSec: 200,
          blockReadBytesPerSec: 300,
          blockWriteBytesPerSec: 400,
        },
      ];

      await repo.insertDockerStats(rows);

      const params = mockPool.queries[0].params;
      // Params follow the INSERT column order (time, host, container_id, ...).
      expect(params[3]).toEqual(['nginx']);
      expect(params[4]).toEqual(['nginx:latest']);
      expect(params[5]).toEqual([25.5]);
      expect(params[6]).toEqual([1024]);
      expect(params[7]).toEqual([2048]);
      expect(params[8]).toEqual([50]);
      expect(params[9]).toEqual([100]);
      expect(params[10]).toEqual([200]);
      expect(params[11]).toEqual([300]);
      expect(params[12]).toEqual([400]);
    });

    it('should handle multiple rows', async () => {
      const rows = [
        {
          time: new Date('2024-01-01'),
          host: 'host1',
          containerId: 'abc',
          containerName: 'nginx',
          image: 'nginx:latest',
          cpuPercent: 10,
          memoryUsage: 100,
          memoryLimit: 200,
          memoryPercent: 50,
          networkRxBytesPerSec: 0,
          networkTxBytesPerSec: 0,
          blockReadBytesPerSec: 0,
          blockWriteBytesPerSec: 0,
        },
        {
          time: new Date('2024-01-01'),
          host: 'host1',
          containerId: 'def',
          containerName: 'redis',
          image: 'redis:latest',
          cpuPercent: 5,
          memoryUsage: 50,
          memoryLimit: 100,
          memoryPercent: 50,
          networkRxBytesPerSec: 0,
          networkTxBytesPerSec: 0,
          blockReadBytesPerSec: 0,
          blockWriteBytesPerSec: 0,
        },
      ];

      await repo.insertDockerStats(rows);

      expect(mockPool.queries[0].params[1]).toEqual(['host1', 'host1']);
      expect(mockPool.queries[0].params[2]).toEqual(['abc', 'def']);
    });

    it('should propagate errors', async () => {
      mockPool.setError(new Error('DB error'));

      await expect(repo.insertDockerStats([{
        time: new Date(),
        host: 'h',
        containerId: 'c',
        containerName: null,
        image: null,
        cpuPercent: null,
        memoryUsage: null,
        memoryLimit: null,
        memoryPercent: null,
        networkRxBytesPerSec: null,
        networkTxBytesPerSec: null,
        blockReadBytesPerSec: null,
        blockWriteBytesPerSec: null,
      }])).rejects.toThrow('DB error');
    });
  });

  it.each([
    ['nothing while the database is away, because the collector logs the outage once', 'ECONNREFUSED', 0],
    ['an error of the database', '42P01', 1],
  ])('a failed docker insert logs %s', async (_what, code, lines) => {
    mockPool.setError(Object.assign(new Error('failed'), { code }));
    await repo.insertDockerStats([{ time: new Date(), host: 'h', containerId: 'c' } as NewDockerStat]).catch(() => undefined);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(lines);
  });

  describe('insertZFSStats', () => {
    const zfsStat = (overrides: Partial<NewZFSStat> = {}): NewZFSStat => ({
      time: new Date('2024-01-01'),
      host: 'server1',
      pool: 'tank',
      entity: 'tank',
      entityType: 'pool',
      indent: 0,
      capacityAllocBytes: '1000',
      capacityFreeBytes: '2000',
      readOpsPerSec: 10,
      writeOpsPerSec: 5,
      readBytesPerSec: 1024,
      writeBytesPerSec: 512,
      state: 'ONLINE',
      readErrors: '0',
      writeErrors: '1',
      checksumErrors: '2',
      ...overrides,
    });

    it('should skip insert for empty rows', async () => {
      await repo.insertZFSStats([]);
      expect(mockPool.queries).toHaveLength(0);
    });

    it('should insert rows with correct parameters', async () => {
      await repo.insertZFSStats([zfsStat()]);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('INSERT INTO zfs_stats');
      expect(mockPool.queries[0].params.slice(1, 12)).toEqual([
        ['server1'], ['tank'], ['tank'], ['pool'], [0], ['1000'], ['2000'], [10], [5], [1024], [512],
      ]);
    });

    it('stores the device state and its cumulative error counters', async () => {
      await repo.insertZFSStats([zfsStat({ state: 'DEGRADED', checksumErrors: '18446744073709551615' })]);

      expect(mockPool.queries[0].sql).toContain('state, read_errors, write_errors, checksum_errors');
      expect(mockPool.queries[0].params.slice(13)).toEqual([['DEGRADED'], ['0'], ['1'], ['18446744073709551615']]);
    });

    it('binds byte counts past 2^53 to the bigint columns as exact decimal text', async () => {
      await repo.insertZFSStats([zfsStat({ capacityAllocBytes: '9007199254740993', capacityFreeBytes: '18446744073709551615' })]);

      const params = mockPool.queries[0].params;
      expect(mockPool.queries[0].sql).toContain('$7::bigint[], $8::bigint[]');
      expect(params[6]).toEqual(['9007199254740993']);
      expect(params[7]).toEqual(['18446744073709551615']);
    });

    it('should derive utilization_percent from the capacity', async () => {
      await repo.insertZFSStats([zfsStat({ capacityAllocBytes: '750', capacityFreeBytes: '250' })]);

      expect(mockPool.queries[0].params[12]).toEqual([75]);
    });

    it('should treat zero total capacity as 0% utilization instead of dividing by zero', async () => {
      await repo.insertZFSStats([zfsStat({ capacityAllocBytes: '0', capacityFreeBytes: '0' })]);

      expect(mockPool.queries[0].params[12]).toEqual([0]);
    });

    it('stores NULL, not 0, for a node with no capacity and no I/O', async () => {
      await repo.insertZFSStats([zfsStat({
        entity: 'tank/@spares/sdz',
        entityType: 'disk',
        capacityAllocBytes: null,
        capacityFreeBytes: null,
        readOpsPerSec: null,
        writeOpsPerSec: null,
        readBytesPerSec: null,
        writeBytesPerSec: null,
      })]);

      expect(mockPool.queries[0].params.slice(6, 13)).toEqual([[null], [null], [null], [null], [null], [null], [null]]);
    });

    it('should propagate errors', async () => {
      mockPool.setError(new Error('ZFS DB error'));

      await expect(repo.insertZFSStats([zfsStat()])).rejects.toThrow('ZFS DB error');
    });
  });

  describe('getDockerStatsSince', () => {
    it('should query with Date parameter', async () => {
      const since = new Date('2024-01-01T00:00:00Z');
      await repo.getDockerStatsSince(since);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('docker_stats');
      expect(mockPool.queries[0].sql).toContain('time > $1');
      expect(mockPool.queries[0].params).toEqual([since]);
    });

    it('should return rows from query result, converting time to epoch ms', async () => {
      const rowTime = new Date();
      const mockRows = [{
        time: rowTime, host: 'h1', container_id: 'c1',
        container_name: 'nginx', image: 'nginx:latest',
        cpu_percent: 10, memory_usage: 100, memory_limit: 200,
        memory_percent: 50, network_rx_bytes_per_sec: 0,
        network_tx_bytes_per_sec: 0, block_io_read_bytes_per_sec: 0,
        block_io_write_bytes_per_sec: 0,
      }];
      mockPool.pushResult(mockRows);

      const result = await repo.getDockerStatsSince(new Date());
      expect(result).toEqual([{ ...mockRows[0], time: rowTime.getTime() }]);
    });
  });

  describe('getZFSStatsSince', () => {
    it('should query with Date parameter', async () => {
      const since = new Date('2024-01-01T00:00:00Z');
      await repo.getZFSStatsSince(since);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('zfs_stats');
      expect(mockPool.queries[0].sql).toContain('time > $1');
      expect(mockPool.queries[0].params).toEqual([since]);
    });
  });

  describe('getZFSLastSample', () => {
    it('asks for the host\'s rows at exactly its last success', async () => {
      await repo.getZFSLastSample('pve1', new Date('2026-11-29T00:32:04.063Z'));
      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].params).toEqual(['pve1', new Date('2026-11-29T00:32:04.063Z')]);
    });
  });

  describe('getDockerStatsHistory', () => {
    it('should use 1s bucket for short windows (≤ 300s)', async () => {
      await repo.getDockerStatsHistory(60);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('docker_stats');
      expect(mockPool.queries[0].sql).toContain('time_bucket');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(60), 1]);
    });

    it('reads one container with the same buckets as the read of all containers', async () => {
      await repo.getDockerStatsHistory(310, { host: 'server1', containerId: 'abc' });

      expect(mockPool.queries[0].sql).toContain('AND host = $3 AND container_id = $4');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(310), 2, 'server1', 'abc']);
    });

    it('should jump to 2s bucket at the 301s boundary', async () => {
      await repo.getDockerStatsHistory(301);

      // bucketSeconds = Math.max(1, Math.ceil(301 / 300)) = 2
      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('time_bucket');
      expect(mockPool.queries[0].sql).toContain('docker_stats');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(301), 2]);
    });

    it('should use larger bucket for long windows to cap at ~300 data points', async () => {
      await repo.getDockerStatsHistory(1800);

      // bucketSeconds = Math.max(1, Math.ceil(1800 / 300)) = 6
      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('time_bucket');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(1800), 6]);
    });
  });

  describe('getZFSStatsHistory', () => {
    it('should use 1s bucket for short windows (≤ 300s)', async () => {
      await repo.getZFSStatsHistory(120);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('zfs_stats');
      expect(mockPool.queries[0].sql).toContain('time_bucket');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(120), 1]);
    });

    it('should use larger bucket for long windows to cap at ~300 data points', async () => {
      await repo.getZFSStatsHistory(1800);

      // bucketSeconds = Math.max(1, Math.ceil(1800 / 300)) = 6
      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('time_bucket');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(1800), 6]);
    });

    it('reads the state from raw samples, and none from the rollups, which have no such column', async () => {
      await repo.getZFSStatsHistory(90);
      await repo.getZFSStatsHistory(3600);

      expect(mockPool.queries[0].sql).toContain('last(state, time) AS state');
      expect(mockPool.queries[1].sql).toContain('NULL::text AS state');
    });

    it('should return rows set via setDefault', async () => {
      const rawRow = {
        time: new Date('2024-01-01T00:00:00.000Z'),
        host: 'default-host',
        pool: 'data',
        entity: 'data',
        entity_type: 'pool',
        indent: 0,
        capacity_alloc: 500,
        capacity_free: 500,
        read_ops_per_sec: null,
        write_ops_per_sec: null,
        read_bytes_per_sec: null,
        write_bytes_per_sec: null,
        utilization_percent: null,
        state: 'ONLINE',
      };
      mockPool.setDefault([rawRow]);
      const result = await repo.getZFSStatsHistory(60);
      expect(result).toHaveLength(1);
      expect(result[0].host).toBe('default-host');
      mockPool.setDefault([]);
    });

    it('drops a row whose entity_type this build does not know instead of failing the read', async () => {
      const row = (entity_type: string) => ({
        time: new Date('2024-01-01T00:00:00.000Z'),
        host: 'server1',
        pool: 'tank',
        entity: 'tank',
        entity_type,
        indent: 0,
        capacity_alloc: null,
        capacity_free: null,
        read_ops_per_sec: null,
        write_ops_per_sec: null,
        read_bytes_per_sec: null,
        write_bytes_per_sec: null,
        utilization_percent: null,
        state: 'ONLINE',
      });
      mockPool.pushResult([row('pool'), row('future_type'), row('group')]);
      const errorSpy = spyOn(console, 'error').mockImplementation(() => {});

      const result = await repo.getZFSStatsSince(new Date('2024-01-01T00:00:00Z'));

      expect(result.map((r) => r.entity_type)).toEqual(['pool', 'group']);
      errorSpy.mockRestore();
    });

    it('should map a zfs row through toZFSStatsRow', async () => {
      const rawRow = {
        time: new Date('2024-01-01T00:00:00.000Z'),
        host: 'server1',
        pool: 'tank',
        entity: 'tank',
        entity_type: 'pool',
        indent: 0,
        capacity_alloc: 1000000000,
        capacity_free: 2000000000,
        read_ops_per_sec: 42,
        write_ops_per_sec: 7,
        read_bytes_per_sec: 1048576,
        write_bytes_per_sec: 512,
        utilization_percent: null,
        state: 'ONLINE',
      };
      mockPool.pushResult([rawRow]);

      const result = await repo.getZFSStatsHistory(120);

      expect(result).toHaveLength(1);
      expect(result[0].host).toBe('server1');
      expect(result[0].pool).toBe('tank');
      expect(result[0].capacity_alloc).toBe(1000000000);
      expect(result[0].capacity_free).toBe(2000000000);
      expect(result[0].read_ops_per_sec).toBe(42);
      expect(result[0].utilization_percent).toBeNull();
      expect(result[0].indent).toBe(0);
    });
  });

  describe('getDockerStatsForContainer', () => {
    // Each call issues two queries: a bounds query (actual data extent) + the bucketed data query.
    // The bounds query (queries[0]) returns actual_span_secs; the data query (queries[1]) returns rows.
    // When bounds returns no rows, bucket falls back to requested range.
    // Accepts an array of container IDs and queries with ANY($N) to unify history across recreations.

    it('should query with correct time range and container filter', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries).toHaveLength(2);
      // Bounds query uses ANY for container IDs
      expect(mockPool.queries[0].sql).toContain('actual_span_secs');
      expect(mockPool.queries[0].sql).toContain('container_id = ANY($3)');
      expect(mockPool.queries[0].params).toEqual([from, to, ['abc123']]);
      // Data query
      expect(mockPool.queries[1].sql).toContain('docker_stats');
      expect(mockPool.queries[1].sql).toContain('time_bucket');
      expect(mockPool.queries[1].sql).toContain('container_id = ANY($4)');
      expect(mockPool.queries[1].params).toEqual([from, to, 1, ['abc123']]);
    });

    it('should accept multiple container IDs for service group queries', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123', 'def456', 'ghi789'], undefined, from, to);

      expect(mockPool.queries[0].params).toEqual([from, to, ['abc123', 'def456', 'ghi789']]);
      expect(mockPool.queries[1].params).toEqual([from, to, 1, ['abc123', 'def456', 'ghi789']]);
    });

    it('should group by time bucket without container_id (unified series)', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      const sql = mockPool.queries[1].sql;
      // Groups by time + host only - no container_id in GROUP BY
      expect(sql).toContain('GROUP BY time_bucket');
      expect(sql).not.toContain('GROUP BY time_bucket(make_interval(secs => $3), time), host, container_id');
      // Uses last() to preserve a representative container_id in the output
      expect(sql).toContain('last(container_id, time)');
    });

    it('should append host filter when host is provided', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123'], 'server1', from, to);

      expect(mockPool.queries).toHaveLength(2);
      // Bounds query includes host filter
      expect(mockPool.queries[0].sql).toContain('host = $4');
      expect(mockPool.queries[0].params).toEqual([from, to, ['abc123'], 'server1']);
      // Data query includes host filter
      expect(mockPool.queries[1].sql).toContain('host = $5');
      expect(mockPool.queries[1].params).toEqual([from, to, 1, ['abc123'], 'server1']);
    });

    it('should not include host filter when host is undefined', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[1].sql).not.toContain('host = $5');
      expect(mockPool.queries[1].params).toEqual([from, to, 1, ['abc123']]);
    });

    it('should use 1s bucket for short windows (≤ 300s with default targetPoints)', async () => {
      const { from, to } = recentWindow(300);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      // Bounds returns empty → falls back to requested 300s / 300 targetPoints = 1s bucket
      expect(mockPool.queries[1].params[2]).toBe(1);
    });

    it('should compute larger buckets for longer time ranges', async () => {
      const { from, to } = recentWindow(1800);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      // Bounds returns empty → falls back to requested 1800s / 300 targetPoints = 6s bucket
      expect(mockPool.queries[1].params[2]).toBe(6);
    });

    it('should floor the bucket at the tier resolution once past the raw window', async () => {
      const { from, to } = recentWindow(3600);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      // 3600s reads docker_stats_1m, so ceil(3600 / 300) = 12s is floored to the tier's 60s.
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[1].params[2]).toBe(60);
    });

    it('should respect custom targetPoints', async () => {
      const { from, to } = recentWindow(600);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to, 100);

      // Bounds returns empty → falls back to requested 600s / 100 targetPoints = 6s bucket
      expect(mockPool.queries[1].params[2]).toBe(6);
    });

    it('should bucket based on actual data extent when shorter than requested range', async () => {
      const { from, to } = recentWindow(1800);

      // Bounds query returns actual data spanning only 600 seconds
      mockPool.pushResult([{ actual_span_secs: 600 }]);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      // 600s actual / 300 targetPoints = 2s bucket (not 1800/300 = 6s)
      expect(mockPool.queries[1].params[2]).toBe(2);
    });

    it('should return rows from query result, converting time to epoch ms', async () => {
      const { from, to } = recentWindow(300);
      const rowTime = new Date();
      const mockRows = [{
        time: rowTime, host: 'h1', container_id: 'abc123',
        container_name: 'nginx', image: 'nginx:latest',
        cpu_percent: 10, memory_usage: 100, memory_limit: 200,
        memory_percent: 50, network_rx_bytes_per_sec: 0,
        network_tx_bytes_per_sec: 0, block_io_read_bytes_per_sec: 0,
        block_io_write_bytes_per_sec: 0,
      }];
      // Push bounds result (consumed first), then data result
      mockPool.pushResult([{ actual_span_secs: 300 }]);
      mockPool.pushResult(mockRows);

      const result = await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);
      expect(result).toEqual([{ ...mockRows[0], time: rowTime.getTime() }]);
    });
  });

  describe('insertProxmoxStats', () => {
    it('should skip insert for empty rows', async () => {
      await repo.insertProxmoxStats([]);
      expect(mockPool.queries).toHaveLength(0);
    });

    it('should insert rows with correct parameters', async () => {
      const rows = [
        {
          time: new Date('2024-01-01'),
          host: 'proxmox-host',
          entity_type: 'node' as const,
          node: 'pve1',
          entity_id: 'pve1',
          entity_name: 'pve1',
          status: 'online',
          cpu: 2,
          max_cpu: 8,
          mem: 4e9,
          max_mem: 16e9,
          disk: 50e9,
          max_disk: 500e9,
          uptime: 86400,
          vmid: null,
          netin: null,
          netout: null,
          net_in_bytes_per_sec: null,
          net_out_bytes_per_sec: null,
          disk_read_bytes_per_sec: null,
          disk_write_bytes_per_sec: null,
          storage_type: null,
          storage_content: null,
          storage_avail: null,
          storage_shared: null,
          cluster_version: null,
        },
      ];

      await repo.insertProxmoxStats(rows);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('INSERT INTO proxmox_stats');
      expect(mockPool.queries[0].params[0]).toEqual([new Date('2024-01-01')]);
      expect(mockPool.queries[0].params[1]).toEqual(['proxmox-host']);
      expect(mockPool.queries[0].params[2]).toEqual(['node']);
      expect(mockPool.queries[0].params[3]).toEqual(['pve1']);
      expect(mockPool.queries[0].params[4]).toEqual(['pve1']);
    });

    it('should handle multiple rows with mixed entity types', async () => {
      const rows = [
        {
          time: new Date('2024-01-01'),
          host: 'h',
          entity_type: 'cluster' as const,
          node: null,
          entity_id: 'cluster',
          entity_name: 'cluster',
          status: 'quorate',
          cpu: 4,
          max_cpu: 16,
          mem: 8e9,
          max_mem: 32e9,
          disk: 100e9,
          max_disk: 1000e9,
          uptime: null,
          vmid: null,
          netin: null,
          netout: null,
          net_in_bytes_per_sec: null,
          net_out_bytes_per_sec: null,
          disk_read_bytes_per_sec: null,
          disk_write_bytes_per_sec: null,
          storage_type: null,
          storage_content: null,
          storage_avail: null,
          storage_shared: null,
          cluster_version: 5,
        },
        {
          time: new Date('2024-01-01'),
          host: 'h',
          entity_type: 'qemu' as const,
          node: 'pve1',
          entity_id: '100',
          entity_name: 'ubuntu-vm',
          status: 'running',
          cpu: 0.5,
          max_cpu: 4,
          mem: 2e9,
          max_mem: 4e9,
          disk: 10e9,
          max_disk: 50e9,
          uptime: 3600,
          vmid: 100,
          netin: 1000000,
          netout: 500000,
          net_in_bytes_per_sec: 1500,
          net_out_bytes_per_sec: 750,
          disk_read_bytes_per_sec: 2048,
          disk_write_bytes_per_sec: 1024,
          storage_type: null,
          storage_content: null,
          storage_avail: null,
          storage_shared: null,
          cluster_version: null,
        },
        {
          time: new Date('2024-01-01'),
          host: 'h',
          entity_type: 'storage' as const,
          node: 'pve1',
          entity_id: 'pve1/local',
          entity_name: 'local',
          status: 'active',
          cpu: null,
          max_cpu: null,
          mem: null,
          max_mem: null,
          disk: 20e9,
          max_disk: 100e9,
          uptime: null,
          vmid: null,
          netin: null,
          netout: null,
          net_in_bytes_per_sec: null,
          net_out_bytes_per_sec: null,
          disk_read_bytes_per_sec: null,
          disk_write_bytes_per_sec: null,
          storage_type: 'dir',
          storage_content: 'rootdir,images',
          storage_avail: 80e9,
          storage_shared: false,
          cluster_version: null,
        },
      ];

      await repo.insertProxmoxStats(rows);

      expect(mockPool.queries).toHaveLength(1);
      // Verify entity_types array
      expect(mockPool.queries[0].params[2]).toEqual(['cluster', 'qemu', 'storage']);
      // Verify vmids array
      expect(mockPool.queries[0].params[14]).toEqual([null, 100, null]);
      // Verify storage_types array
      expect(mockPool.queries[0].params[17]).toEqual([null, null, 'dir']);
      // Verify cluster_versions array
      expect(mockPool.queries[0].params[21]).toEqual([5, null, null]);
      expect(mockPool.queries[0].params.slice(22)).toEqual([
        [null, 1500, null],
        [null, 750, null],
        [null, 2048, null],
        [null, 1024, null],
      ]);
    });

    it('should propagate errors', async () => {
      mockPool.setError(new Error('PX DB error'));

      await expect(repo.insertProxmoxStats([{
        time: new Date(),
        host: 'h',
        entity_type: 'cluster',
        node: null,
        entity_id: 'c',
        entity_name: 'c',
        status: 'quorate',
        cpu: 0,
        max_cpu: 0,
        mem: 0,
        max_mem: 0,
        disk: 0,
        max_disk: 0,
        uptime: null,
        vmid: null,
        netin: null,
        netout: null,
        net_in_bytes_per_sec: null,
        net_out_bytes_per_sec: null,
        disk_read_bytes_per_sec: null,
        disk_write_bytes_per_sec: null,
        storage_type: null,
        storage_content: null,
        storage_avail: null,
        storage_shared: null,
        cluster_version: null,
      }])).rejects.toThrow('PX DB error');
    });
  });

  describe('getProxmoxStatsSince', () => {
    it('should query with Date parameter', async () => {
      const since = new Date('2024-01-01T00:00:00Z');
      await repo.getProxmoxStatsSince(since);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('proxmox_stats');
      expect(mockPool.queries[0].sql).toContain('time > $1');
      expect(mockPool.queries[0].params).toEqual([since]);
    });

    it('should return rows from query result, converting time to epoch ms', async () => {
      const rowTime = new Date();
      const mockRows = [{
        time: rowTime, host: 'h', entity_type: 'node' as const,
        node: 'pve1', entity_id: 'pve1', entity_name: 'pve1',
        status: 'online', cpu: 1, max_cpu: 4,
        mem: null, max_mem: null, disk: null, max_disk: null,
        uptime: null, vmid: null,
        net_in_bytes_per_sec: null, net_out_bytes_per_sec: null, disk_read_bytes_per_sec: null, disk_write_bytes_per_sec: null,
        storage_type: null, storage_content: null, storage_avail: null,
        storage_shared: null, cluster_version: null,
      }];
      mockPool.pushResult(mockRows);

      const result = await repo.getProxmoxStatsSince(new Date());
      expect(result).toEqual([{ ...mockRows[0], time: rowTime.getTime() }]);
    });

    it('skips and logs a row whose entity_type the schema does not know, keeping the rest of the batch', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      const rowTime = new Date('2024-01-01T00:00:00Z');
      const valid = {
        time: rowTime, host: 'h', entity_type: 'node' as const,
        node: 'pve1', entity_id: 'pve1', entity_name: 'pve1',
        status: 'online', cpu: 1, max_cpu: 4,
        mem: null, max_mem: null, disk: null, max_disk: null,
        uptime: null, vmid: null,
        net_in_bytes_per_sec: null, net_out_bytes_per_sec: null, disk_read_bytes_per_sec: null, disk_write_bytes_per_sec: null,
        storage_type: null, storage_content: null, storage_avail: null,
        storage_shared: null, cluster_version: null,
      };
      mockPool.pushResult([{ ...valid, entity_type: 'vm' }, valid]);

      const result = await repo.getProxmoxStatsSince(new Date());

      expect(result).toEqual([{ ...valid, time: rowTime.getTime() }]);
      expect(String(errorSpy.mock.calls[0][0])).toContain('proxmox_stats.entity_type');
      errorSpy.mockRestore();
    });

    it('logs an unknown entity_type once across repeated polls, while still skipping every row', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      const bad = {
        time: new Date(), host: 'h', entity_type: 'vm',
        node: null, entity_id: 'x', entity_name: null, status: null, cpu: null, max_cpu: null,
        mem: null, max_mem: null, disk: null, max_disk: null,
        uptime: null, vmid: null,
        net_in_bytes_per_sec: null, net_out_bytes_per_sec: null, disk_read_bytes_per_sec: null, disk_write_bytes_per_sec: null,
        storage_type: null, storage_content: null, storage_avail: null,
        storage_shared: null, cluster_version: null,
      };
      for (let poll = 0; poll < 5; poll += 1) {
        mockPool.pushResult([bad, bad]);
        expect(await repo.getProxmoxStatsSince(new Date())).toEqual([]);
      }
      expect(errorSpy).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it('skips an unknown entity_type on the history read too', async () => {
      const errorSpy = spyOn(console, 'error').mockImplementation(() => undefined);
      mockPool.pushResult([{
        time: new Date(), host: 'h', entity_type: 'vm',
        node: null, entity_id: 'x', entity_name: null, status: null, cpu: null, max_cpu: null,
        mem: null, max_mem: null, disk: null, max_disk: null,
        uptime: null, vmid: null,
        net_in_bytes_per_sec: null, net_out_bytes_per_sec: null, disk_read_bytes_per_sec: null, disk_write_bytes_per_sec: null,
        storage_type: null, storage_content: null, storage_avail: null,
        storage_shared: null, cluster_version: null,
      }]);

      expect(await repo.getProxmoxStatsHistory(60)).toEqual([]);
      errorSpy.mockRestore();
    });
  });

  describe('getProxmoxStatsHistory', () => {
    it('should query with a bound cutoff parameter', async () => {
      await repo.getProxmoxStatsHistory(120);

      expect(mockPool.queries).toHaveLength(1);
      expect(mockPool.queries[0].sql).toContain('proxmox_stats');
      expect(mockPool.queries[0].sql).toContain('WHERE time > $1');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(120)]);
    });

    it('should return rows from query result, converting time to epoch ms', async () => {
      const rowTime = new Date();
      const mockRows = [{
        time: rowTime, host: 'h', entity_type: 'cluster' as const,
        node: null, entity_id: 'cluster', entity_name: 'test',
        status: null, cpu: null, max_cpu: null,
        mem: null, max_mem: null, disk: null, max_disk: null,
        uptime: null, vmid: null,
        net_in_bytes_per_sec: null, net_out_bytes_per_sec: null, disk_read_bytes_per_sec: null, disk_write_bytes_per_sec: null,
        storage_type: null, storage_content: null, storage_avail: null,
        storage_shared: null, cluster_version: 3,
      }];
      mockPool.pushResult(mockRows);

      const result = await repo.getProxmoxStatsHistory(60);
      expect(result).toEqual([{ ...mockRows[0], time: rowTime.getTime() }]);
    });
  });

  describe('history reads bind their cutoff', () => {
    const DAY_SECONDS = 24 * 60 * 60;
    const windows = [
      ['30 minutes', 1800],
      ['2 days', 2 * DAY_SECONDS],
      ['30 days', 30 * DAY_SECONDS],
    ] as const;
    const reads = {
      docker: (seconds: number) => repo.getDockerStatsHistory(seconds),
      zfs: (seconds: number) => repo.getZFSStatsHistory(seconds),
      proxmox: (seconds: number) => repo.getProxmoxStatsHistory(seconds),
    };

    for (const [source, read] of Object.entries(reads)) {
      it(`${source} keeps NOW() and make_interval out of the window filter`, async () => {
        await read(1800);

        const sql = mockPool.queries[0].sql;
        expect(sql).toContain('WHERE time > $1\n');
        expect(sql).not.toMatch(/NOW\(\)/i);
        expect(mockPool.queries[0].params[0]).toBeInstanceOf(Date);
      });

      for (const [label, seconds] of windows) {
        it(`${source} filters a ${label} window at exactly now minus the window`, async () => {
          await read(seconds);

          expect((mockPool.queries[0].params[0] as Date).getTime()).toBe(NOW_MS - seconds * 1000);
        });
      }
    }

    it('keeps the tier and bucket for each window', async () => {
      for (const [, seconds] of windows) await repo.getDockerStatsHistory(seconds);

      expect(mockPool.queries.map((q) => q.params[1])).toEqual([6, 576, 8640]);
      expect(mockPool.queries[0].sql).toContain('FROM docker_stats\n');
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[2].sql).toContain('FROM docker_stats_1h_avg');
    });
  });

  describe('retention tier routing', () => {
    it('serves a 30-minute window from raw docker_stats', async () => {
      await repo.getDockerStatsHistory(1800);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats\n');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(1800), 6]);
    });

    it('crosses to docker_stats_1m one second past 30 minutes', async () => {
      await repo.getDockerStatsHistory(1801);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1m');
      // Bucket floors at the tier's own 60s resolution instead of ceil(1801 / 300) = 7.
      expect(mockPool.queries[0].params).toEqual([cutoffFor(1801), 60]);
    });

    it('stays on docker_stats_1m at exactly 2 days', async () => {
      await repo.getDockerStatsHistory(172800);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(172800), 576]);
    });

    it('crosses to the hourly averaged view one second past 2 days', async () => {
      await repo.getDockerStatsHistory(172801);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1h_avg');
      expect(mockPool.queries[0].params).toEqual([cutoffFor(172801), 3600]);
    });

    it('routes zfs windows across the same three boundaries', async () => {
      await repo.getZFSStatsHistory(1800);
      await repo.getZFSStatsHistory(1801);
      await repo.getZFSStatsHistory(172800);
      await repo.getZFSStatsHistory(172801);

      expect(mockPool.queries[0].sql).toContain('FROM zfs_stats\n');
      expect(mockPool.queries[1].sql).toContain('FROM zfs_stats_1m');
      expect(mockPool.queries[2].sql).toContain('FROM zfs_stats_1m');
      expect(mockPool.queries[3].sql).toContain('FROM zfs_stats_1h_avg');
      expect(mockPool.queries[1].params).toEqual([cutoffFor(1801), 60]);
      expect(mockPool.queries[3].params).toEqual([cutoffFor(172801), 3600]);
    });

    it('routes proxmox windows across the same three boundaries', async () => {
      await repo.getProxmoxStatsHistory(1800);
      await repo.getProxmoxStatsHistory(1801);
      await repo.getProxmoxStatsHistory(172801);

      expect(mockPool.queries[0].sql).toContain('FROM proxmox_stats\n');
      expect(mockPool.queries[1].sql).toContain('FROM proxmox_stats_1m');
      expect(mockPool.queries[2].sql).toContain('FROM proxmox_stats_1h_avg');
    });

    it('routes both the bounds and data query of a long container range to the same tier', async () => {
      const { from, to } = recentWindow(7 * 24 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries).toHaveLength(2);
      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1h_avg');
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1h_avg');
      expect(mockPool.queries[1].params[2]).toBe(3600);
    });

    it('keeps a short container range on raw', async () => {
      const { from, to } = recentWindow(1200);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats\n');
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats\n');
    });

    it('serves a one-day container range from the minute aggregate', async () => {
      const { from, to } = recentWindow(24 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[1].params[2]).toBe(288);
    });

    it('lifts a short window off raw once its start is older than raw retention', async () => {
      const { from, to } = pannedWindow(1800, 25 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1m');
      expect(mockPool.queries[1].params[2]).toBe(60);
    });

    it('keeps a short window on raw while its start is still inside raw retention', async () => {
      const { from, to } = pannedWindow(1800, 23 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[1].sql).toContain('FROM docker_stats\n');
      expect(mockPool.queries[1].params[2]).toBe(6);
    });

    it('lifts a short window to the hourly view once its start is older than minute retention', async () => {
      const { from, to } = pannedWindow(1800, 90 * 24 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[0].sql).toContain('FROM docker_stats_1h_avg');
      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1h_avg');
      expect(mockPool.queries[1].params[2]).toBe(3600);
    });

    it('lifts a one-day window to the hourly view once its start is older than minute retention', async () => {
      const { from, to } = pannedWindow(24 * 60 * 60, 60 * 24 * 60 * 60);

      await repo.getDockerStatsForContainer(['abc123'], undefined, from, to);

      expect(mockPool.queries[1].sql).toContain('FROM docker_stats_1h_avg');
    });
  });

  describe('resolveStatsTier boundaries', () => {
    const HOUR = 60 * 60;
    const DAY = 24 * HOUR;

    it.each([
      [1800, 'docker_stats', 1],
      [1801, 'docker_stats_1m', 60],
      [2 * DAY, 'docker_stats_1m', 60],
      [2 * DAY + 1, 'docker_stats_1h_avg', 3600],
    ])('a %ds window ending now reads %s', (windowSeconds, relation, minBucketSeconds) => {
      expect(resolveStatsTier('docker_stats', windowSeconds as number)).toEqual({
        relation: relation as string,
        minBucketSeconds: minBucketSeconds as number,
      });
    });

    it.each([
      [24 * HOUR - 1, 'docker_stats'],
      [24 * HOUR, 'docker_stats_1m'],
      [30 * DAY, 'docker_stats_1m'],
      [30 * DAY + 1, 'docker_stats_1h_avg'],
    ])('a 30-minute window starting %ds ago reads %s', (startAge, relation) => {
      expect(resolveStatsTier('docker_stats', 1800, startAge as number).relation).toBe(relation);
    });

    it('never routes below the tier the window span alone would pick', () => {
      expect(resolveStatsTier('zfs_stats', 7 * DAY, 60).relation).toBe('zfs_stats_1h_avg');
    });

    it('applies the same boundaries to every source', () => {
      expect(resolveStatsTier('zfs_stats', 1800, 25 * HOUR).relation).toBe('zfs_stats_1m');
      expect(resolveStatsTier('proxmox_stats', 1800, 25 * HOUR).relation).toBe('proxmox_stats_1m');
      expect(resolveStatsTier('proxmox_stats', 1800, 40 * DAY).relation).toBe(
        'proxmox_stats_1h_avg',
      );
    });
  });

  describe('numeric columns reach the wire as float8', () => {
    it('casts the BIGINT and numeric docker columns on the raw read and both history shapes', async () => {
      await repo.getDockerStatsSince(new Date('2024-01-01T00:00:00Z'));
      await repo.getDockerStatsHistory(172801);
      await repo.getDockerStatsForContainer(['abc123'], undefined, new Date('2024-01-01T00:00:00Z'), new Date('2024-01-02T00:00:00Z'));

      const [rawSql, historySql, , containerSql] = mockPool.queries.map((query) => query.sql);
      expect(rawSql).toContain('memory_usage::float8 AS memory_usage');
      expect(rawSql).toContain('memory_limit::float8 AS memory_limit');
      for (const sql of [historySql, containerSql]) {
        expect(sql).toContain('AVG(memory_usage)::float8');
        expect(sql).toContain('AVG(memory_limit)::float8');
      }
    });

    it('casts the BIGINT and numeric zfs columns on the raw read and the history read', async () => {
      await repo.getZFSStatsSince(new Date('2024-01-01T00:00:00Z'));
      await repo.getZFSStatsHistory(172801);

      const [rawSql, historySql] = mockPool.queries.map((query) => query.sql);
      expect(rawSql).toContain('capacity_alloc::float8 AS capacity_alloc');
      expect(rawSql).toContain('capacity_free::float8  AS capacity_free');
      expect(historySql).toContain('AVG(capacity_alloc)::float8');
      expect(historySql).toContain('AVG(capacity_free)::float8');
    });

    it('selects an explicit float8-cast projection on the raw and rollup proxmox queries', async () => {
      await repo.getProxmoxStatsSince(new Date('2024-01-01T00:00:00Z'));
      await repo.getProxmoxStatsHistory(172801);

      const rawSql = mockPool.queries[0].sql;
      const rollupSql = mockPool.queries[1].sql;
      for (const sql of [rawSql, rollupSql]) {
        expect(sql).toContain('mem::float8 AS mem');
        expect(sql).toContain('max_mem::float8 AS max_mem');
        expect(sql).toContain('disk::float8 AS disk');
        expect(sql).toContain('max_disk::float8 AS max_disk');
        expect(sql).toContain('uptime::float8 AS uptime');
        expect(sql).toContain('net_in_bytes_per_sec, net_out_bytes_per_sec, disk_read_bytes_per_sec, disk_write_bytes_per_sec');
        expect(sql).not.toContain('netin');
        expect(sql).toContain('storage_avail::float8 AS storage_avail');
      }
      expect(rawSql).toContain('FROM proxmox_stats WHERE');
      expect(rollupSql).toContain('FROM proxmox_stats_1h_avg');
    });
  });

  describe('mock-pool clearError', () => {
    it('clearError allows queries to succeed after setError', async () => {
      mockPool.setError(new Error('temporary failure'));
      await expect(repo.getZFSStatsHistory(60)).rejects.toThrow('temporary failure');

      mockPool.clearError();
      const result = await repo.getZFSStatsHistory(60);
      expect(result).toEqual([]);
    });
  });

});
