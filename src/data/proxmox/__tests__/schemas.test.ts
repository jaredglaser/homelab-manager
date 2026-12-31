import { describe, it, expect } from 'bun:test';
import {
  PROXMOX_ADDRESS_REQUIRED,
  PROXMOX_INVALID_ADDRESS,
  PROXMOX_INVALID_PORT,
  PROXMOX_INVALID_TOKEN,
  PROXMOX_INVALID_TOKEN_ID,
  PROXMOX_IPV6_NEEDS_BRACKETS,
  PROXMOX_SECRET_MISSING,
  PROXMOX_SECRET_REQUIRED,
} from '@/lib/errors/proxmox-connection-copy';
import {
  getHistoricalProxmoxStatsSchema,
  proxmoxConnectionFormSchema,
  saveProxmoxConnectionSchema,
  testProxmoxConnectionSchema,
} from '../schemas';

describe('getHistoricalProxmoxStatsSchema', () => {
  it('defaults seconds to 120', () => {
    expect(getHistoricalProxmoxStatsSchema.parse({}).seconds).toBe(120);
  });

  it('accepts valid seconds', () => {
    expect(getHistoricalProxmoxStatsSchema.parse({ seconds: 300 }).seconds).toBe(300);
  });

  it('accepts seconds as undefined', () => {
    expect(getHistoricalProxmoxStatsSchema.parse({ seconds: undefined }).seconds).toBe(120);
  });

  it('rejects zero seconds', () => {
    expect(() => getHistoricalProxmoxStatsSchema.parse({ seconds: 0 })).toThrow();
  });

  it('rejects negative seconds', () => {
    expect(() => getHistoricalProxmoxStatsSchema.parse({ seconds: -1 })).toThrow();
  });

  it('rejects fractional seconds', () => {
    expect(() => getHistoricalProxmoxStatsSchema.parse({ seconds: 1.5 })).toThrow();
  });
});

const valid = { address: 'pve.lan', port: 8006, tokenId: 'root@pam!hlm', tokenSecret: 'secret', allowSelfSignedCerts: true };

interface Checked { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }

/** The first message per field, which is the one the form shows. */
function messages(result: Checked): Record<string, string> {
  const shown: Record<string, string> = {};
  for (const { path, message } of result.error?.issues ?? []) shown[String(path[0])] ??= message;
  return shown;
}

const formErrors = (change: Record<string, unknown>) =>
  messages(proxmoxConnectionFormSchema(null).safeParse({ ...valid, port: '8006', ...change }));

describe('Proxmox connection rules, the same for the form, a save and a test', () => {
  it.each([
    ['address', '', PROXMOX_ADDRESS_REQUIRED],
    ['address', '   ', PROXMOX_ADDRESS_REQUIRED],
    ['address', 'fd00::10', PROXMOX_IPV6_NEEDS_BRACKETS],
    ['address', '::ffff:10.0.0.5', PROXMOX_IPV6_NEEDS_BRACKETS],
    ['address', 'pve.lan:8006', PROXMOX_INVALID_ADDRESS],
    ['address', 'https://pve.lan', PROXMOX_INVALID_ADDRESS],
    ['address', `${'a.'.repeat(126)}aa`, PROXMOX_INVALID_ADDRESS],
    ['port', 0, PROXMOX_INVALID_PORT],
    ['port', 65536, PROXMOX_INVALID_PORT],
    ['port', 80.5, PROXMOX_INVALID_PORT],
    ['port', -1, PROXMOX_INVALID_PORT],
    ['tokenId', '', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pam', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root!homelab', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pam!', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pam!1token', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'ro ot@pam!t', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@p!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pam!h', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@1pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'a:b@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'a/b@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pam!hlm!x', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'root@pa+m!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenId', 'jäne@pam!hlm', PROXMOX_INVALID_TOKEN_ID],
    ['tokenSecret', '', PROXMOX_SECRET_MISSING],
    ['tokenSecret', 'has space', PROXMOX_INVALID_TOKEN],
    ['tokenSecret', 'ünicode', PROXMOX_INVALID_TOKEN],
    ['tokenSecret', 'x'.repeat(257), PROXMOX_INVALID_TOKEN],
  ])('refuse the %s %p', (field, value, message) => {
    const expected = { [field]: message };
    expect(formErrors({ [field]: field === 'port' ? String(value) : value })).toEqual(expected);
    expect(messages(saveProxmoxConnectionSchema.safeParse({ ...valid, [field]: value }))).toEqual(expected);
    expect(messages(testProxmoxConnectionSchema.safeParse({ ...valid, [field]: value }))).toEqual(expected);
  });

  it.each([
    ['address', '[fd00::10]'],
    ['address', '192.168.1.10'],
    ['port', 1],
    ['port', 65535],
    ['tokenId', 'root@pam!homelab-manager'],
    ['tokenId', 'svc.mon@pve!t_1'],
    ['tokenId', 'jane@corp.com@authentik!hlm'],
    ['tokenId', 'ops!team@ldap!hlm'],
    ['tokenId', 'root@pve-2.lab_x!a.b-c_d'],
    ['tokenSecret', '12345678-1234-1234-1234-123456789012'],
  ])('take the %s %p', (field, value) => {
    expect(formErrors({ [field]: field === 'port' ? String(value) : value })).toEqual({});
    expect(saveProxmoxConnectionSchema.parse({ ...valid, [field]: value })).toEqual({ ...valid, [field]: value });
    expect(testProxmoxConnectionSchema.parse({ ...valid, [field]: value })).toEqual({ ...valid, [field]: value });
  });

  it('keep refusing a token ID or secret with spaces around it on the server, which the form trims before sending', () => {
    for (const field of ['tokenId', 'tokenSecret'] as const) {
      const padded = ` ${valid[field]} `;
      expect(saveProxmoxConnectionSchema.safeParse({ ...valid, [field]: padded }).success).toBe(false);
      expect(proxmoxConnectionFormSchema(null).parse({ ...valid, port: ' 8006 ', [field]: padded })).toEqual(valid);
    }
  });
});

describe('proxmoxConnectionFormSchema', () => {
  it.each(['', 'abc', '80.5', '8e3', '0x50'])('refuses the port %p', (port) => {
    expect(formErrors({ port })).toEqual({ port: PROXMOX_INVALID_PORT });
  });

  it('reports every missing field at once', () => {
    expect(formErrors({ address: '', port: '', tokenId: '', tokenSecret: '' })).toEqual({
      address: PROXMOX_ADDRESS_REQUIRED,
      port: PROXMOX_INVALID_PORT,
      tokenId: PROXMOX_INVALID_TOKEN_ID,
      tokenSecret: PROXMOX_SECRET_MISSING,
    });
  });

  it('takes a blank secret only while the stored one still applies', () => {
    const edit = (change: Record<string, unknown>) =>
      messages(proxmoxConnectionFormSchema(valid).safeParse({ ...valid, port: '8006', tokenSecret: '', ...change }));
    expect(edit({ allowSelfSignedCerts: false })).toEqual({});
    for (const change of [{ address: 'pve2.lan' }, { port: '8007' }, { tokenId: 'Root@pam!hlm' }]) {
      expect(edit(change)).toEqual({ tokenSecret: PROXMOX_SECRET_REQUIRED });
      expect(edit({ ...change, tokenSecret: 'new-secret' })).toEqual({});
    }
  });
});
