import { describe, expect, it } from 'bun:test';
import { poolProblemMessage, worstZfsState, zfsDeviceState } from '@/lib/zfs/device-state';

describe('zfsDeviceState', () => {
  it('gives each state zpool prints its word', () => {
    const words = ['ONLINE', 'DEGRADED', 'FAULTED', 'OFFLINE', 'UNAVAIL', 'REMOVED', 'SUSPENDED'].map((raw) => zfsDeviceState(raw)?.label);
    expect(words).toEqual(['Online', 'Degraded', 'Faulted', 'Offline', 'Unavailable', 'Removed', 'Suspended']);
  });

  it('gives a spare that waits or is in use, and a device without a state, none', () => {
    for (const raw of ['AVAIL', 'INUSE', null]) expect(zfsDeviceState(raw)).toBeNull();
  });
});

describe('worstZfsState', () => {
  const worst = (...raw: (string | null)[]) => worstZfsState(raw.map(zfsDeviceState))?.label ?? null;

  it('picks the worst state, whatever the order', () => {
    expect(worst('ONLINE', 'DEGRADED', 'FAULTED')).toBe('Faulted');
    expect(worst('SUSPENDED', 'FAULTED')).toBe('Suspended');
    expect(worst(null, 'DEGRADED', 'ONLINE')).toBe('Degraded');
    expect(worst(null)).toBeNull();
  });
});

describe('poolProblemMessage', () => {
  const message = (raw: string) => poolProblemMessage('tank', 'pve1', zfsDeviceState(raw)!);

  it('says that a degraded pool is still readable', () => {
    expect(message('DEGRADED')).toBe('tank on pve1 is degraded. A device has failed or is missing, so the pool has lost redundancy. Your data is still readable.');
  });

  it('names the state of a faulted, suspended or unavailable pool, whose data may be unavailable', () => {
    expect(message('FAULTED')).toBe('tank on pve1 is faulted. Data on this pool may be unavailable.');
    expect(message('SUSPENDED')).toBe('tank on pve1 is suspended. Data on this pool may be unavailable.');
    expect(message('UNAVAIL')).toBe('tank on pve1 is unavailable. Data on this pool may be unavailable.');
  });

  it('says nothing about an online pool', () => {
    expect(message('ONLINE')).toBeNull();
  });
});
