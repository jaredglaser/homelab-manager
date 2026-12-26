import { describe, it, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { certificateFingerprint } from '../cert-fingerprint';

describe('certificateFingerprint', () => {
  it('digests a certificate the way the agent prints it', () => {
    const pem = `-----BEGIN CERTIFICATE-----\n${Buffer.from('hello').toString('base64')}\n-----END CERTIFICATE-----\n`;
    const expected = 'SHA256:' + createHash('sha256').update('hello').digest('base64').replace(/=+$/, '');
    expect(certificateFingerprint(pem)).toBe(expected);
  });
});
