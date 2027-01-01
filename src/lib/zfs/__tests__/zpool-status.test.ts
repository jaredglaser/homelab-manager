import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readZpoolStatus, ZpoolStatusError, type StatusDevice } from '../zpool-status';

function fixture(version: string): string {
  return readFileSync(join(import.meta.dir, 'fixtures', `zpool-status-${version}.json`), 'utf-8');
}

type Tree = [name: string, childId: string | null, path: string | null, state: string | null, errors: (string | null)[], space: (string | null)[], children: Tree[]];

function tree(device: StatusDevice): Tree {
  expect(device.hasChildren).toBe(device.children.length > 0);
  return [
    device.name,
    device.childId,
    device.path,
    device.state,
    [device.readErrors, device.writeErrors, device.checksumErrors],
    [device.allocBytes, device.totalBytes],
    device.children.map(tree),
  ];
}

function layout(stdout: string) {
  return readZpoolStatus(stdout).map((pool) => ({
    name: pool.name,
    state: pool.state,
    space: [pool.allocBytes, pool.totalBytes],
    devices: pool.devices.map(tree),
    groups: pool.groups.map((group) => [group.kind, group.devices.map(tree)]),
  }));
}

const NO_ERRORS = ['0', '0', '0'];
const leaf = (name: string, path: string, state = 'ONLINE', errors = NO_ERRORS): Tree => [name, null, `/dev/disk/by-id/${path}`, state, errors, [null, null], []];

describe('readZpoolStatus', () => {
  test('reads the OpenZFS 2.3.3 layout: a raidz, a mirror pool and every group kind, nested mirrors included', () => {
    expect(layout(fixture('2.3.3'))).toEqual([
      {
        name: 'rpool',
        state: 'ONLINE',
        space: ['32212254720', '498216206336'],
        devices: [['mirror-0', '0', null, 'ONLINE', NO_ERRORS, ['32212254720', '498216206336'], [leaf('ata-SSD_A-part3', 'ata-SSD_A-part3'), leaf('ata-SSD_B-part3', 'ata-SSD_B-part3')]]],
        groups: [],
      },
      {
        name: 'tank',
        state: 'DEGRADED',
        space: ['6608881278976', '12627814797312'],
        devices: [['raidz1-0', '0', null, 'DEGRADED', NO_ERRORS, ['6597069766656', '11991548690432'], [
          leaf('ata-HDD_1', 'ata-HDD_1-part1'),
          leaf('ata-HDD_2', 'ata-HDD_2-part1', 'FAULTED', ['3', '0', '12']),
          leaf('ata-HDD_3', 'ata-HDD_3-part1'),
        ]]],
        groups: [
          ['special', [['mirror-2', '2', null, 'ONLINE', NO_ERRORS, ['10737418240', '498216206336'], [leaf('nvme-META_A', 'nvme-META_A-part1'), leaf('nvme-META_B', 'nvme-META_B-part1')]]]],
          ['dedup', [['nvme-DDT', null, '/dev/disk/by-id/nvme-DDT-part1', 'ONLINE', NO_ERRORS, ['1073741824', '128043712512'], []]]],
          ['logs', [['mirror-1', '1', null, 'ONLINE', NO_ERRORS, ['1048576', '16106127360'], [leaf('nvme-LOG_A', 'nvme-LOG_A-part1'), leaf('nvme-LOG_B', 'nvme-LOG_B-part1')]]]],
          ['cache', [['nvme-CACHE_A', null, '/dev/disk/by-id/nvme-CACHE_A-part1', 'ONLINE', NO_ERRORS, ['53687091200', '256060514304'], []]]],
          ['spares', [['ata-HDD_SPARE', null, '/dev/disk/by-id/ata-HDD_SPARE-part1', 'AVAIL', [null, null, null], [null, null], []]]],
        ],
      },
    ]);
  });

  test('gives a device it cannot open, and a closed one, the word zpool prints as text', () => {
    const spares = { a: { name: 'a', state: 'CANT_OPEN' }, b: { name: 'b', state: 'CLOSED' }, c: { name: 'c', state: 'REMOVED' } };
    const [pool] = readZpoolStatus(JSON.stringify({ pools: { tank: { name: 'tank', state: 'ONLINE', spares } } }));
    expect(pool.groups[0].devices.map((device) => device.state)).toEqual(['UNAVAIL', 'OFFLINE', 'REMOVED']);
  });

  test('reads the OpenZFS 2.4.4 layout: a single-disk pool, a degraded mirror and a single-disk log', () => {
    expect(layout(fixture('2.4.4'))).toEqual([
      {
        name: 'rpool',
        state: 'ONLINE',
        space: ['21474836480', '498216206336'],
        devices: [['nvme-BOOT-part3', null, '/dev/disk/by-id/nvme-BOOT-part3', 'ONLINE', NO_ERRORS, ['21474836480', '498216206336'], []]],
        groups: [],
      },
      {
        name: 'tank',
        state: 'DEGRADED',
        space: ['2210834415616', '8642279260160'],
        devices: [['mirror-0', '0', null, 'DEGRADED', NO_ERRORS, ['2199023255552', '7999913213952'], [
          leaf('ata-HDD_4', 'ata-HDD_4-part1'),
          leaf('ata-HDD_5', 'ata-HDD_5-part1', 'UNAVAIL', ['0', '5', '7']),
        ]]],
        groups: [
          ['special', [['mirror-2', '2', null, 'ONLINE', NO_ERRORS, ['10737418240', '498216206336'], [leaf('nvme-META_C', 'nvme-META_C-part1'), leaf('nvme-META_D', 'nvme-META_D-part1')]]]],
          ['dedup', [['nvme-DDT', null, '/dev/disk/by-id/nvme-DDT-part1', 'ONLINE', NO_ERRORS, ['1073741824', '128043712512'], []]]],
          ['logs', [['nvme-LOG_C', null, '/dev/disk/by-id/nvme-LOG_C-part1', 'ONLINE', NO_ERRORS, ['0', '16106127360'], []]]],
          ['cache', [['nvme-CACHE_B', null, '/dev/disk/by-id/nvme-CACHE_B-part1', 'ONLINE', NO_ERRORS, ['0', '256060514304'], []]]],
          ['spares', [['ata-HDD_SPARE2', null, '/dev/disk/by-id/ata-HDD_SPARE2-part1', 'AVAIL', [null, null, null], [null, null], []]]],
        ],
      },
    ]);
  });

  test('sorts pools by name whatever order zpool prints them in', () => {
    const pools = { zeta: { name: 'zeta' }, alpha: { name: 'alpha' }, mid: { name: 'mid' } };
    expect(readZpoolStatus(JSON.stringify({ pools })).map((pool) => pool.name)).toEqual(['alpha', 'mid', 'zeta']);
  });

  test('reads a pool without its root vdev as having no devices and no space', () => {
    expect(layout(JSON.stringify({ pools: { tank: { name: 'tank', state: 'UNAVAIL' } } }))).toEqual([
      { name: 'tank', state: 'UNAVAIL', space: [null, null], devices: [], groups: [] },
    ]);
  });

  test('names a device by its name field, by its key when it has none, and gives a leaf, or a non-leaf without a -<id> suffix, no child id', () => {
    const vdevs = { 'odd-vdev': { vdevs: { 'disk-4': {} } }, key: { name: 'mirror-3', vdevs: { sdb: {} } }, vdev7: { vdevs: { sdc: {} } } };
    const pools = readZpoolStatus(JSON.stringify({ pools: { tank: { name: 'tank', vdevs: { tank: { vdevs } } } } }));
    const bare = (name: string, childId: string | null, children: Tree[]): Tree => [name, childId, null, null, [null, null, null], [null, null], children];
    expect(pools[0].devices.map(tree)).toEqual([
      bare('odd-vdev', null, [bare('disk-4', null, [])]),
      bare('mirror-3', '3', [bare('sdb', null, [])]),
      bare('vdev7', null, [bare('sdc', null, [])]),
    ]);
  });

  test('reads an alloc_space left out next to a total_space as 0, and leaves both out of a device that has neither', () => {
    const pools = readZpoolStatus(JSON.stringify({ pools: { tank: { name: 'tank', vdevs: { tank: { total_space: 10, vdevs: { sda: {} } } } } } }));
    expect([pools[0].allocBytes, pools[0].totalBytes]).toEqual(['0', '10']);
    expect([pools[0].devices[0].allocBytes, pools[0].devices[0].totalBytes]).toEqual([null, null]);
  });

  test('prints counts past 2^53 as whole digits, never in exponent form', () => {
    const pools = readZpoolStatus(JSON.stringify({ pools: { tank: { name: 'tank', vdevs: { tank: { alloc_space: 1e21, total_space: 2 ** 60 } } } } }));
    expect([pools[0].allocBytes, pools[0].totalBytes]).toEqual(['1000000000000000000000', '1152921504606846976']);
  });

  test('reads no pools from the output of a node without any, or with no pools key', () => {
    expect(readZpoolStatus('{"output_version":{"command":"zpool status","vers_major":0,"vers_minor":1},"pools":{}}')).toEqual([]);
    expect(readZpoolStatus('{}')).toEqual([]);
  });

  test.each([
    ['text that is not JSON', 'no pools available', 'zpool status printed something that is not JSON'],
    ['a pool name that is not a string', '{"pools":{"tank":{"name":7}}}', 'zpool status JSON has an unexpected shape'],
    ['a count printed as a string', '{"pools":{"tank":{"name":"tank","vdevs":{"tank":{"read_errors":"0"}}}}}', 'zpool status JSON has an unexpected shape'],
    ['a negative count', '{"pools":{"tank":{"name":"tank","vdevs":{"tank":{"read_errors":-1}}}}}', 'zpool status JSON has an unexpected shape'],
    ['an empty pool name', '{"pools":{"tank":{"name":""}}}', 'zpool status JSON has an unexpected shape'],
  ])('refuses %s', (_label, stdout, message) => {
    expect(() => readZpoolStatus(stdout)).toThrow(ZpoolStatusError);
    expect(() => readZpoolStatus(stdout)).toThrow(message);
  });
});
