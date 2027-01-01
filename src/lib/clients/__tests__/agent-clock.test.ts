import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { loadTrustedPublicKey, verifyAgentJwt } from '@homelab-manager/agent/lib/jwt-auth';
import { exportJWK, generateKeyPair } from 'jose';
import { signAgentJwt } from '@/lib/crypto/agent-jwt';
import { clockRefusal } from '../agent-clock';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0, 400);

const refusedBy = (secondsAhead: number, status = 401) =>
  new Response('Unauthorized', { status, headers: { Date: new Date(NOW + secondsAhead * 1000).toUTCString() } });

describe('clockRefusal', () => {
  beforeEach(() => {
    setSystemTime(NOW);
  });

  afterEach(() => {
    setSystemTime();
  });

  it.each([
    [-30, '30 seconds behind'],
    [60, '60 seconds ahead of'],
    [-119, '119 seconds behind'],
    [-120, '2 minutes behind'],
    [3600, '60 minutes ahead of'],
    [-2 * 3600, '2 hours behind'],
    [-3 * 86_400, '3 days behind'],
  ])('says how far off an agent clock %i seconds from ours is', (secondsAhead, text) => {
    expect(clockRefusal(refusedBy(secondsAhead))).toBe(text);
  });

  it('blames the clock for exactly the differences at which the agent refuses a good token', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const trusted = await loadTrustedPublicKey(JSON.stringify(await exportJWK(publicKey)));
    const token = await signAgentJwt(privateKey, 'nas01');

    for (const secondsAhead of [-60, -7, -6, -5, -4, 0, 33, 34, 35, 36, 60]) {
      setSystemTime(NOW + secondsAhead * 1000);
      const refused = await verifyAgentJwt(token, trusted, 'nas01').then(() => false, () => true);
      setSystemTime(NOW);
      expect([secondsAhead, clockRefusal(refusedBy(secondsAhead)) !== null]).toEqual([secondsAhead, refused]);
    }
  });

  it('blames nothing on the clock without a time in the answer, or when the agent did not refuse the token', () => {
    expect(clockRefusal(new Response('Unauthorized', { status: 401 }))).toBeNull();
    expect(clockRefusal(refusedBy(-30, 500))).toBeNull();
  });
});
