import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { loadTrustedPublicKey, verifyAgentJwt } from '@homelab-manager/agent/lib/jwt-auth';
import { exportJWK, generateKeyPair } from 'jose';
import { signAgentJwt } from '@/lib/crypto/agent-jwt';
import { agentResponse } from '@/lib/test/agent-response';
import { clockRefusal } from '../agent-clock';

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0, 400);

const dateHeader = (secondsAhead: number) => ({ Date: new Date(NOW + secondsAhead * 1000).toUTCString() });
const refusedBy = (secondsAhead: number, status = 401) => agentResponse('Unauthorized', { status, headers: dateHeader(secondsAhead) });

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
  ])('says how far off an agent clock %i seconds from ours is', async (secondsAhead, text) => {
    expect(await clockRefusal(refusedBy(secondsAhead), NOW)).toBe(text);
  });

  it('blames the clock for exactly the differences at which the agent refuses a good token', async () => {
    const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
    const trusted = await loadTrustedPublicKey(JSON.stringify(await exportJWK(publicKey)));
    const token = await signAgentJwt(privateKey, 'nas01');

    for (const secondsAhead of [-60, -7, -6, -5, -4, 0, 33, 34, 35, 36, 60]) {
      setSystemTime(NOW + secondsAhead * 1000);
      const refused = await verifyAgentJwt(token, trusted, 'nas01').then(() => false, () => true);
      setSystemTime(NOW);
      expect([secondsAhead, await clockRefusal(refusedBy(secondsAhead), NOW) !== null]).toEqual([secondsAhead, refused]);
    }
  });

  it('blames nothing on the clock without a time in the answer, or when the agent did not refuse the token', async () => {
    expect(await clockRefusal(agentResponse('Unauthorized', { status: 401 }), NOW)).toBeNull();
    expect(await clockRefusal(refusedBy(-30, 500), NOW)).toBeNull();
  });

  it.each([
    ['with a right clock, answered after 7 seconds', 0, 7],
    ['with a clock 4 seconds behind, answered after 3 seconds', -4, 3],
    ['that got the token when it had expired on a slow connection', 40, 40],
  ])('does not blame the clock of an agent %s', async (_case, dateAhead, answeredAfter) => {
    setSystemTime(NOW + answeredAfter * 1000);
    expect(await clockRefusal(refusedBy(dateAhead), NOW)).toBeNull();
  });

  it('does not take the time of a stored answer for the time of the agent', async () => {
    const stored = refusedBy(-600);
    stored.headers.set('Age', '600');
    expect(await clockRefusal(stored, NOW)).toBeNull();
  });

  it('blames the clock of an agent without the identity header, but not when something else refused, and leaves the body unread', async () => {
    expect(await clockRefusal(new Response('Unauthorized', { status: 401, headers: dateHeader(-30) }), NOW)).toBe('30 seconds behind');

    const loginPage = new Response('<html>Sign in</html>', { status: 401, headers: dateHeader(-60) });
    expect(await clockRefusal(loginPage, NOW)).toBeNull();
    expect(await loginPage.text()).toBe('<html>Sign in</html>');
  });
});
