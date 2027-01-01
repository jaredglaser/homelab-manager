import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildZFSHostHierarchy } from '@/lib/utils/zfs-hierarchy-builder';
import type { NewZFSStat } from '@/lib/database/repositories/stats-repository';
import type { ZFSStatsRow } from '@/types/zfs';
import { parseInfluxLine, type ZpoolStatsLine } from '@/lib/zfs/zpool-influxdb';
import { readZpoolStatus } from '@/lib/zfs/zpool-status';
import { buildZfsSampleRows, influxDeviceKey, ZfsCounterTracker } from '../zfs-sample';

const FIXTURES = join(import.meta.dir, 'fixtures');
const VERSIONS = ['2.3.3', '2.4.4'] as const;

function fixtureLines(version: string, sample: number): ZpoolStatsLine[] {
  const text = readFileSync(join(FIXTURES, `zpool-influxdb-${version}-sample${sample}.txt`), 'utf-8');
  return text.split('\n').filter((line) => line !== '' && !line.startsWith('#')).flatMap((line) => {
    const parsed = parseInfluxLine(line);
    if (parsed.kind === 'malformed') throw new Error(`fixture line did not parse: ${parsed.reason}`);
    return parsed.kind === 'stats' ? [parsed.line] : [];
  });
}

function fixtureLayout(version: string) {
  return readZpoolStatus(readFileSync(join(FIXTURES, `zpool-status-${version}.json`), 'utf-8'));
}

function byEntity(rows: NewZFSStat[]): Map<string, NewZFSStat> {
  return new Map(rows.map((row) => [row.entity, row]));
}

function asReadRows(rows: NewZFSStat[]): ZFSStatsRow[] {
  return rows.map((row) => ({
    time: row.time.getTime(),
    host: row.host,
    pool: row.pool,
    entity: row.entity,
    entity_type: row.entityType,
    indent: row.indent,
    capacity_alloc: row.capacityAllocBytes === null ? null : Number(row.capacityAllocBytes),
    capacity_free: row.capacityFreeBytes === null ? null : Number(row.capacityFreeBytes),
    read_ops_per_sec: row.readOpsPerSec,
    write_ops_per_sec: row.writeOpsPerSec,
    read_bytes_per_sec: row.readBytesPerSec,
    write_bytes_per_sec: row.writeBytesPerSec,
    utilization_percent: null,
    state: row.state,
  }));
}

function twoSamples(version: string, host = 'pve1') {
  const layout = fixtureLayout(version);
  const tracker = new ZfsCounterTracker();
  const first = buildZfsSampleRows({ host, time: new Date(1000), lines: fixtureLines(version, 1), layout, tracker });
  const second = buildZfsSampleRows({ host, time: new Date(2000), lines: fixtureLines(version, 2), layout, tracker });
  return { first, second };
}

describe('influxDeviceKey', () => {
  it('names non-leaf segments by id and the leaf by its path', () => {
    expect(influxDeviceKey('root', null)).toBe('');
    expect(influxDeviceKey('root/raidz-0', null)).toBe('/id:0');
    expect(influxDeviceKey('root/mirror-1/disk-0', '/dev/sdb1')).toBe('/id:1/path:/dev/sdb1');
    expect(influxDeviceKey('root/disk-2', '/dev/sdc1')).toBe('/path:/dev/sdc1');
    expect(influxDeviceKey('mirror-0', null)).toBeNull();
    expect(influxDeviceKey('root/mirror', null)).toBeNull();
  });
});

describe('buildZfsSampleRows', () => {
  const EXPECTED = {
    '2.3.3': {
      tank: { alloc: '6608881278976', free: String(12627814797312 - 6608881278976), state: 'DEGRADED' },
      failed: { entity: 'tank/raidz1-0/ata-HDD_2', state: 'FAULTED', readErrors: '3', writeErrors: '0', checksumErrors: '12' },
      logs: 'tank/@logs/mirror-1/nvme-LOG_A',
      special: 'tank/@special/mirror-2/nvme-META_B',
      cache: { entity: 'tank/@cache/nvme-CACHE_A', alloc: '53687091200', free: '202373423104' },
      spare: 'tank/@spares/ata-HDD_SPARE',
    },
    '2.4.4': {
      tank: { alloc: '2210834415616', free: String(8642279260160 - 2210834415616), state: 'DEGRADED' },
      failed: { entity: 'tank/mirror-0/ata-HDD_5', state: 'UNAVAIL', readErrors: '0', writeErrors: '5', checksumErrors: '7' },
      logs: 'tank/@logs/nvme-LOG_C',
      special: 'tank/@special/mirror-2/nvme-META_D',
      cache: { entity: 'tank/@cache/nvme-CACHE_B', alloc: '0', free: '256060514304' },
      spare: 'tank/@spares/ata-HDD_SPARE2',
    },
  } as const;

  it.each(VERSIONS)('reads the pool numbers of OpenZFS %s: capacity, state and rates from the counters', (version) => {
    const { first, second } = twoSamples(version);
    const tank = byEntity(second).get('tank');
    const expected = EXPECTED[version].tank;

    expect(byEntity(first).get('tank')?.readOpsPerSec).toBeNull();
    expect(tank).toMatchObject({
      entityType: 'pool', indent: 0, state: expected.state,
      capacityAllocBytes: expected.alloc, capacityFreeBytes: expected.free,
      readOpsPerSec: 100, writeOpsPerSec: 200, readBytesPerSec: 409600, writeBytesPerSec: 819200,
      readErrors: '0', writeErrors: '0', checksumErrors: '0',
    });
    expect(byEntity(second).get('rpool')).toMatchObject({ state: 'ONLINE', readOpsPerSec: 100 });
    for (const row of second) {
      expect(row.time).toEqual(new Date(2000));
      expect(row.host).toBe('pve1');
    }
  });

  it.each(VERSIONS)('places every device group of OpenZFS %s, with a failed device keeping its state and error counters', (version) => {
    const rows = byEntity(twoSamples(version).second);
    const expected = EXPECTED[version];

    for (const group of ['@special', '@dedup', '@logs', '@cache', '@spares']) {
      expect(rows.get(`tank/${group}`)).toMatchObject({ entityType: 'group', indent: 2, readOpsPerSec: null });
    }
    const { entity, ...failed } = expected.failed;
    expect(rows.get(entity)).toMatchObject({ entityType: 'disk', capacityAllocBytes: null, ...failed });
    expect(rows.get(entity)?.readOpsPerSec).toBeGreaterThan(0);
    expect(rows.get(expected.logs)?.readOpsPerSec).toBeGreaterThan(0);
    expect(rows.get(expected.special)?.writeBytesPerSec).toBeGreaterThan(0);
    expect(rows.get('tank/@dedup/nvme-DDT')).toMatchObject({ entityType: 'disk', indent: 4, capacityAllocBytes: '1073741824' });
    expect(rows.get('tank/@dedup/nvme-DDT')?.readOpsPerSec).toBeGreaterThan(0);
    expect(rows.get(expected.cache.entity)).toMatchObject({
      entityType: 'disk', capacityAllocBytes: expected.cache.alloc, capacityFreeBytes: expected.cache.free, readOpsPerSec: null,
    });
    expect(rows.get(expected.spare)).toMatchObject({ entityType: 'disk', state: 'AVAIL', readErrors: null, readOpsPerSec: null });
  });

  it('lays out the OpenZFS 2.4.4 single-disk rpool as one disk under the pool', () => {
    expect(byEntity(twoSamples('2.4.4').second).get('rpool/nvme-BOOT-part3')).toMatchObject({ entityType: 'disk', indent: 2, capacityAllocBytes: '21474836480' });
  });

  it.each(VERSIONS)('keeps the cache and spare devices of OpenZFS %s status-only, even when a data line names the same path', (version) => {
    const layout = fixtureLayout(version);
    const tank = layout.find((pool) => pool.name === 'tank')!;
    const groupPaths = tank.groups.filter((group) => group.kind === 'cache' || group.kind === 'spares').flatMap((group) => group.devices.map((device) => device.path!));
    const colliding = (lines: ZpoolStatsLine[]) => {
      const root = lines.find((line) => line.pool === 'tank' && line.vdev === 'root')!;
      return [...lines, ...groupPaths.map((path, index) => ({ ...root, vdev: `root/disk-${90 + index}`, path }))];
    };
    const tracker = new ZfsCounterTracker();
    buildZfsSampleRows({ host: 'pve1', time: new Date(1000), lines: colliding(fixtureLines(version, 1)), layout, tracker });
    const rows = byEntity(buildZfsSampleRows({ host: 'pve1', time: new Date(2000), lines: colliding(fixtureLines(version, 2)), layout, tracker }));

    expect(groupPaths.length).toBeGreaterThanOrEqual(2);
    expect(rows.get(EXPECTED[version].cache.entity)?.readOpsPerSec).toBeNull();
    expect(rows.get(EXPECTED[version].spare)?.readOpsPerSec).toBeNull();
  });

  it('writes status-only rows for a pool whose root line missed this sample, so it never drops for a second', () => {
    const lines = fixtureLines('2.3.3', 1).filter((line) => !(line.pool === 'tank' && line.vdev === 'root'));
    const rows = byEntity(buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout: fixtureLayout('2.3.3'), tracker: new ZfsCounterTracker() }));
    expect(rows.get('tank')).toMatchObject({ entityType: 'pool', state: 'DEGRADED', readOpsPerSec: null });
    expect(rows.get('tank/raidz1-0/ata-HDD_2')).toMatchObject({ state: 'FAULTED' });
  });

  it('writes status-only rows for a pool in the layout that zpool_influxdb did not print', () => {
    const lines = fixtureLines('2.3.3', 1).filter((line) => line.pool !== 'tank');
    const rows = byEntity(buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout: fixtureLayout('2.3.3'), tracker: new ZfsCounterTracker() }));
    expect(rows.get('tank')).toMatchObject({ entityType: 'pool', state: 'DEGRADED', capacityAllocBytes: '6608881278976', readOpsPerSec: null });
    expect(rows.get('tank/raidz1-0/ata-HDD_2')).toMatchObject({ state: 'FAULTED', readErrors: '3', checksumErrors: '12', readOpsPerSec: null });
    expect(rows.get('rpool')?.readOpsPerSec).toBeNull();
  });

  it.each(VERSIONS)('builds the page tree for OpenZFS %s from the rows it writes', (version) => {
    const host = buildZFSHostHierarchy(asReadRows(twoSamples(version).second)).get('pve1')!;
    const tank = host.pools.get('tank')!;

    expect([...host.pools.keys()]).toEqual(['rpool', 'tank']);
    expect(tank.children.filter((child) => child.type === 'group').map((child) => child.group)).toEqual(['special', 'dedup', 'logs', 'cache', 'spares']);
  });

  it('computes rates from the counter deltas over the node clock', () => {
    const tracker = new ZfsCounterTracker();
    const line = (timestampNs: bigint, readOps: bigint, readBytes: bigint): ZpoolStatsLine => ({
      pool: 'tank', vdev: 'root', path: null, state: 'ONLINE', timestampNs,
      allocBytes: 1n, freeBytes: 1n, readOps, writeOps: 0n, readBytes, writeBytes: 0n,
      readErrors: 0n, writeErrors: 0n, checksumErrors: 0n,
    });
    expect(tracker.rates(line(1_000_000_000n, 100n, 4096n))).toBeNull();
    expect(tracker.rates(line(3_000_000_000n, 300n, 12288n))).toEqual({
      readOpsPerSec: 100, writeOpsPerSec: 0, readBytesPerSec: 4096, writeBytesPerSec: 0,
    });
  });

  it('leaves a sample blank when the node clock did not move forward', () => {
    const tracker = new ZfsCounterTracker();
    const line = (timestampNs: bigint, readOps: bigint): ZpoolStatsLine => ({
      pool: 'tank', vdev: 'root', path: null, state: 'ONLINE', timestampNs,
      allocBytes: 1n, freeBytes: 1n, readOps, writeOps: 0n, readBytes: 0n, writeBytes: 0n,
      readErrors: 0n, writeErrors: 0n, checksumErrors: 0n,
    });
    tracker.rates(line(5_000_000_000n, 10n));
    expect(tracker.rates(line(5_000_000_000n, 20n))).toBeNull();
    expect(tracker.rates(line(4_000_000_000n, 30n))).toBeNull();
    expect(tracker.rates(line(5_000_000_000n, 40n))?.readOpsPerSec).toBe(10);
  });

  it('leaves the first sample after a pool is exported and imported again blank, even when its counters are higher than before', () => {
    const layout = fixtureLayout('2.3.3');
    const tracker = new ZfsCounterTracker();
    const lines = fixtureLines('2.3.3', 1);
    const later = (offsetSeconds: bigint, extraOps: bigint) => lines.map((line) => ({
      ...line, timestampNs: line.timestampNs + offsetSeconds * 1_000_000_000n, readOps: line.readOps + extraOps,
    }));
    buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout, tracker });
    const exported = buildZfsSampleRows({ host: 'pve1', time: new Date(2), lines: later(1n, 0n).filter((line) => line.pool !== 'tank'), layout, tracker });
    const imported = buildZfsSampleRows({ host: 'pve1', time: new Date(3), lines: later(2n, 5_000n), layout, tracker });

    expect(byEntity(exported).get('rpool')?.readOpsPerSec).toBe(0);
    for (const row of imported.filter((row) => row.pool === 'tank')) expect(row.readOpsPerSec).toBeNull();
    expect(byEntity(imported).get('rpool')?.readOpsPerSec).toBe(5_000);
  });

  it('leaves the first sample blank, and the first after counters reset, instead of a spike or a negative rate', () => {
    const layout = fixtureLayout('2.3.3');
    const tracker = new ZfsCounterTracker();
    const before = fixtureLines('2.3.3', 2);
    const reset = fixtureLines('2.3.3', 1).map((line) => ({ ...line, timestampNs: line.timestampNs + 5_000_000_000n }));
    const after = reset.map((line) => ({
      ...line, timestampNs: line.timestampNs + 1_000_000_000n, readOps: line.readOps + 10n, readBytes: line.readBytes + 40960n,
    }));

    const first = buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines: before, layout, tracker });
    const afterReset = buildZfsSampleRows({ host: 'pve1', time: new Date(2), lines: reset, layout, tracker });
    const next = buildZfsSampleRows({ host: 'pve1', time: new Date(3), lines: after, layout, tracker });

    for (const rows of [first, afterReset]) {
      for (const row of rows) expect(row.readOpsPerSec).toBeNull();
    }
    expect(byEntity(next).get('tank')?.readOpsPerSec).toBe(10);
    for (const row of next) if (row.readOpsPerSec !== null) expect(row.readOpsPerSec).toBeGreaterThanOrEqual(0);
  });

  it('writes one host row for a node with no pools', () => {
    const rows = buildZfsSampleRows({ host: 'pve3', time: new Date(5), lines: [], layout: [], tracker: new ZfsCounterTracker() });
    expect(rows).toEqual([expect.objectContaining({ host: 'pve3', pool: '', entity: '', entityType: 'host' })]);
    expect(buildZFSHostHierarchy(asReadRows(rows)).get('pve3')?.pools.size).toBe(0);
  });

  it('writes only the pool row of a pool imported since the last layout', () => {
    const tracker = new ZfsCounterTracker();
    const lines = fixtureLines('2.3.3', 1);
    const rows = buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout: fixtureLayout('2.3.3').filter((pool) => pool.name !== 'tank'), tracker });
    expect(rows.filter((row) => row.pool === 'tank').map((row) => row.entity)).toEqual(['tank']);
    expect(buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout: null, tracker }).map((row) => row.entity)).toEqual(['rpool', 'tank']);
  });

  it('keeps two cluster nodes with a pool named rpool apart, each under its own node', () => {
    const pve1 = twoSamples('2.3.3', 'pve1').second;
    const pve2 = twoSamples('2.4.4', 'pve2').second;
    const hierarchy = buildZFSHostHierarchy(asReadRows([...pve1, ...pve2]));

    const rpool1 = hierarchy.get('pve1')!.pools.get('rpool')!;
    const rpool2 = hierarchy.get('pve2')!.pools.get('rpool')!;
    expect(rpool1.id).toBe('pve1/rpool');
    expect(rpool2.id).toBe('pve2/rpool');
    expect(rpool1.children.map((child) => child.name)).toEqual(['mirror-0']);
    expect(rpool2.children.map((child) => child.name)).toEqual(['nvme-BOOT-part3']);
  });

  it('writes a pool that zpool status calls suspended as suspended, although zpool_influxdb calls it online', () => {
    const lines = fixtureLines('2.4.4', 1);
    const layout = fixtureLayout('2.4.4').map((pool) => ({ ...pool, state: 'SUSPENDED' }));
    const rows = buildZfsSampleRows({ host: 'pve1', time: new Date(1), lines, layout, tracker: new ZfsCounterTracker() });
    expect(lines.find((line) => line.pool === 'rpool' && line.vdev === 'root')?.state).toBe('ONLINE');
    expect(byEntity(rows).get('rpool')?.state).toBe('SUSPENDED');
  });
});
