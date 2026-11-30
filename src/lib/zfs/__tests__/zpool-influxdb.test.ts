import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseInfluxLine, type ZpoolStatsLine } from '../zpool-influxdb';

const FIXTURES = join(import.meta.dir, 'fixtures');

function fixture(version: string, sample: number): string[] {
  return readFileSync(join(FIXTURES, `zpool-influxdb-${version}-sample${sample}.txt`), 'utf-8')
    .split('\n')
    .filter((line) => line !== '');
}

function stats(raw: string): ZpoolStatsLine {
  const parsed = parseInfluxLine(raw);
  if (parsed.kind !== 'stats') throw new Error(`expected a stats line, got ${JSON.stringify(parsed)}`);
  return parsed.line;
}

function statsOrNull(raw: string): ZpoolStatsLine | null {
  const parsed = parseInfluxLine(raw);
  return parsed.kind === 'stats' ? parsed.line : null;
}

const COUNTERS = 'alloc=10u,free=20u,size=30u,read_bytes=40u,read_errors=1u,read_ops=50u,write_bytes=60u,write_errors=2u,write_ops=70u,checksum_errors=3u,fragmentation=0u';

describe('parseInfluxLine', () => {
  test('reads a leaf line with escaped tags and exact 64-bit counters', () => {
    expect(parseInfluxLine(
      'zpool_stats,name=my\\ pool,state=ONLINE,path=/dev/a\\,b\\=c\\\\d,vdev=root/mirror-0/disk-1 alloc=0u,free=0u,size=0u,read_bytes=18446744073709551615u,read_errors=1u,read_ops=2u,write_bytes=3u,write_errors=4u,write_ops=5u,checksum_errors=6u,fragmentation=0u,slow_ios=9u 1764240000123456789',
    )).toEqual({
      kind: 'stats',
      line: {
        pool: 'my pool',
        vdev: 'root/mirror-0/disk-1',
        path: '/dev/a,b=c\\d',
        state: 'ONLINE',
        timestampNs: 1764240000123456789n,
        allocBytes: 0n,
        freeBytes: 0n,
        readOps: 2n,
        writeOps: 5n,
        readBytes: 18446744073709551615n,
        writeBytes: 3n,
        readErrors: 1n,
        writeErrors: 4n,
        checksumErrors: 6n,
      },
    });
  });

  test('reads a pool or vdev line without a path, and counters printed signed', () => {
    const line = stats(`zpool_stats,name=tank,state=DEGRADED,vdev=root/raidz-0 ${COUNTERS.replaceAll('u,', 'i,').replace(/u$/, 'i')} 1`);
    expect(line).toMatchObject({ pool: 'tank', vdev: 'root/raidz-0', path: null, state: 'DEGRADED', allocBytes: 10n, freeBytes: 20n, readErrors: 1n, writeErrors: 2n, checksumErrors: 3n });
  });

  test('ignores a trailing carriage return', () => {
    expect(stats(`zpool_stats,name=tank,state=ONLINE,vdev=root ${COUNTERS} 7\r`).timestampNs).toBe(7n);
  });

  test('passes over measurements it does not use', () => {
    expect(parseInfluxLine('zpool_scan_stats,function=scrub,name=tank,state=finished pct_done=100.00 1')).toEqual({ kind: 'other' });
    expect(parseInfluxLine('zpool_latency,name=tank,vdev=root total_read_1us=0u 1')).toEqual({ kind: 'other' });
    expect(parseInfluxLine(`zpool_stats_extra,name=tank,state=ONLINE,vdev=root ${COUNTERS} 1`)).toEqual({ kind: 'other' });
  });

  test.each([
    ['one section', 'garbage', 'expected 3 sections, found 1'],
    ['a line cut short', 'zpool_stats,name=tank,state=ONLINE,vdev=root alloc=1u', 'expected 3 sections, found 2'],
    ['a tag without a value', `zpool_stats,name,state=ONLINE,vdev=root ${COUNTERS} 1`, 'unreadable tag'],
    ['a tag with a second unescaped =', `zpool_stats,name=tank=x,state=ONLINE,vdev=root ${COUNTERS} 1`, 'unreadable tag'],
    ['a field without a value', 'zpool_stats,name=tank,state=ONLINE,vdev=root alloc 1', 'unreadable field'],
    ['a timestamp that is not a number', `zpool_stats,name=tank,state=ONLINE,vdev=root ${COUNTERS} notatime`, 'unreadable timestamp'],
    ['no pool name', `zpool_stats,state=ONLINE,vdev=root ${COUNTERS} 1`, 'missing name, vdev or state tag'],
    ['no vdev', `zpool_stats,name=tank,state=ONLINE ${COUNTERS} 1`, 'missing name, vdev or state tag'],
    ['no state', `zpool_stats,name=tank,vdev=root ${COUNTERS} 1`, 'missing name, vdev or state tag'],
    ['a missing counter', 'zpool_stats,name=tank,state=ONLINE,vdev=root alloc=1u 1', 'missing or unreadable free'],
    ['a counter without its suffix', `zpool_stats,name=tank,state=ONLINE,vdev=root ${COUNTERS.replace('read_ops=50u', 'read_ops=50')} 1`, 'missing or unreadable read_ops'],
    ['a fractional counter', `zpool_stats,name=tank,state=ONLINE,vdev=root ${COUNTERS.replace('write_bytes=60u', 'write_bytes=6.5')} 1`, 'missing or unreadable write_bytes'],
    ['a negative counter', `zpool_stats,name=tank,state=ONLINE,vdev=root ${COUNTERS.replace('checksum_errors=3u', 'checksum_errors=-3i')} 1`, 'missing or unreadable checksum_errors'],
  ])('reports %s as malformed', (_label, raw, reason) => {
    expect(parseInfluxLine(raw)).toEqual({ kind: 'malformed', reason });
  });

  describe.each(['2.3.3', '2.4.4'])('the OpenZFS %s fixtures', (version) => {
    test('parse without a malformed line, one stats line per pool, vdev and device', () => {
      for (const sample of [1, 2]) {
        const parsed = fixture(version, sample).map(parseInfluxLine);
        expect(parsed.filter((line) => line.kind === 'malformed')).toEqual([]);
        const lines = parsed.flatMap((line) => (line.kind === 'stats' ? [line.line] : []));
        expect(new Set(lines.map((line) => line.pool))).toEqual(new Set(['rpool', 'tank']));
        expect(lines.filter((line) => line.vdev === 'root').map((line) => line.pool).sort()).toEqual(['rpool', 'tank']);
        for (const line of lines) {
          expect(line.path === null).toBe(line.vdev === 'root' || !/\/disk-\d+$/.test(line.vdev));
        }
      }
    });
  });

  test('reads the failed devices of both fixtures with their state and error counters', () => {
    const failed233 = fixture('2.3.3', 1).map(statsOrNull).find((line) => line?.path === '/dev/disk/by-id/ata-HDD_2-part1');
    expect(failed233).toMatchObject({ pool: 'tank', vdev: 'root/raidz-0/disk-1', state: 'FAULTED', readErrors: 3n, writeErrors: 0n, checksumErrors: 12n });
    const failed244 = fixture('2.4.4', 1).map(statsOrNull).find((line) => line?.path === '/dev/disk/by-id/ata-HDD_5-part1');
    expect(failed244).toMatchObject({ pool: 'tank', state: 'UNAVAIL', readErrors: 0n, writeErrors: 5n, checksumErrors: 7n });
  });
});
