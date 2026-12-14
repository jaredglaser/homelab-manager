import { describe, it, expect } from 'bun:test';
import { createZfsNodeSchema, getHistoricalZFSStatsSchema, getZfsLastSampleSchema, zfsNodeFormSchema } from '../schemas';

describe('getHistoricalZFSStatsSchema', () => {
  it('defaults seconds to 60', () => {
    expect(getHistoricalZFSStatsSchema.parse({}).seconds).toBe(60);
  });

  it('accepts valid seconds', () => {
    expect(getHistoricalZFSStatsSchema.parse({ seconds: 300 }).seconds).toBe(300);
  });

  it('accepts seconds as undefined', () => {
    expect(getHistoricalZFSStatsSchema.parse({ seconds: undefined }).seconds).toBe(60);
  });

  it('rejects zero seconds', () => {
    expect(() => getHistoricalZFSStatsSchema.parse({ seconds: 0 })).toThrow();
  });

  it('rejects negative seconds', () => {
    expect(() => getHistoricalZFSStatsSchema.parse({ seconds: -1 })).toThrow();
  });

  it('rejects fractional seconds', () => {
    expect(() => getHistoricalZFSStatsSchema.parse({ seconds: 1.5 })).toThrow();
  });
});

function firstMessage(result: { error?: { issues: { message: string }[] } }): string | undefined {
  return result.error?.issues[0]?.message;
}

describe('the ZFS node schemas', () => {
  it('turns the form text into what the server receives', () => {
    expect(zfsNodeFormSchema.parse({ name: ' pve1 ', address: 'pve1.lan', port: ' 2222 ', allowedFrom: '' })).toEqual({
      name: 'pve1', address: 'pve1.lan', port: 2222, allowedFrom: null,
    });
  });

  it('defaults the port on the server', () => {
    expect(createZfsNodeSchema.parse({ name: 'pve1', address: 'pve1.lan' }).port).toBe(22);
  });

  it.each([
    [{ name: '' }, 'Enter a name for this node.'],
    [{ name: 'pve 1' }, 'Use only letters, numbers, hyphens and underscores.'],
    [{ name: 'x'.repeat(101) }, 'Use 100 characters or fewer.'],
    [{ allowedFrom: '10.0.0.1 10.0.0.2' }, 'Enter addresses separated by commas, with no spaces or quotes.'],
    [{ address: '' }, 'Enter the host name or IP address of the node.'],
    [{ address: 'a'.repeat(254) }, 'Use 253 characters or fewer.'],
    [{ allowedFrom: 'a'.repeat(256) }, 'Use 255 characters or fewer.'],
    [{ port: 0 }, 'Enter a port from 1 to 65535.'],
    [{ port: 'abc' }, 'Enter a port from 1 to 65535.'],
    [{ address: '[172.17.0.3]' }, 'Use brackets only around an IPv6 address.'],
    [{ address: '[fd00::1' }, 'Close the brackets around the IPv6 address, or leave them out.'],
    [{ address: 'fd00::1]' }, 'Close the brackets around the IPv6 address, or leave them out.'],
    [{ address: '[1.2.3.4:]' }, 'Use brackets only around an IPv6 address.'],
    [{ address: '[:]' }, 'Use brackets only around an IPv6 address.'],
    [{ address: '[pve1.lan]' }, 'Use brackets only around an IPv6 address.'],
    [{ address: '1.2.3.4:' }, 'Enter a host name or IP address.'],
    [{ address: ':' }, 'Enter a host name or IP address.'],
    [{ address: 'fd00:::1' }, 'Enter a host name or IP address.'],
    [{ address: 'fe80::1%eth0' }, 'Leave out the zone ID (the % and what follows it), or use a host name.'],
    [{ address: '[fe80::1%eth0]' }, 'Leave out the zone ID (the % and what follows it), or use a host name.'],
    [{ address: '[::1]%eth0' }, 'Leave out the zone ID (the % and what follows it), or use a host name.'],
  ])('refuses %p on the server in words a user can act on', (override, message) => {
    expect(firstMessage(createZfsNodeSchema.safeParse({ name: 'pve1', address: 'pve1.lan', ...override }))).toBe(message);
  });

  it.each(['[fd00::5]', 'fd00::5', ' [fd00::5] '])('stores the IPv6 address %p without brackets, as ssh2 connects to it', (address) => {
    expect(createZfsNodeSchema.parse({ name: 'pve1', address }).address).toBe('fd00::5');
    expect(zfsNodeFormSchema.parse({ name: 'pve1', address, port: '22' }).address).toBe('fd00::5');
  });
});

describe('zfs node address', () => {
  it.each(['pve1', 'pve1.lan', '192.168.1.10', '::1', 'FD00::5', '::ffff:192.168.1.10'])('accepts %p as it is', (address) => {
    expect(createZfsNodeSchema.parse({ name: 'pve1', address }).address).toBe(address);
  });
});

describe('getZfsLastSampleSchema', () => {
  it('accepts the last time a Date can hold and refuses one past it', () => {
    expect(getZfsLastSampleSchema.parse({ host: 'pve1', at: 8_640_000_000_000_000 }).at).toBe(8_640_000_000_000_000);
    expect(firstMessage(getZfsLastSampleSchema.safeParse({ host: 'pve1', at: 9e15 }))).toBe('Use a valid time.');
    expect(firstMessage(getZfsLastSampleSchema.safeParse({ host: 'pve1', at: 0 }))).toBe('Use a valid time.');
  });
});
