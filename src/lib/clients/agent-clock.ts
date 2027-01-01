import { AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS, AGENT_TOKEN_LIFETIME_SECONDS } from '@homelab-manager/agent/types';
import { MAX_AGENT_FAILURE_BODY_BYTES, readBoundedBody } from '@/lib/clients/agent-http';
import { carriesAgentIdentity, NOT_ANSWERING_BODY_TIMEOUT_MS } from '@/lib/clients/agent-identity';

const UNITS = [
  { name: 'days', seconds: 86_400 },
  { name: 'hours', seconds: 3600 },
  { name: 'minutes', seconds: 60 },
] as const;

function duration(seconds: number): string {
  const unit = UNITS.find((candidate) => seconds >= 2 * candidate.seconds);
  return unit ? `${Math.round(seconds / unit.seconds)} ${unit.name}` : `${seconds} seconds`;
}

/** Agents up to v0.3.0 send no identity header. They answer a refused token with exactly this body. */
async function isAgentRefusal(response: Response): Promise<boolean> {
  if (carriesAgentIdentity(response)) return true;
  // The caller still reads the body when the clock is not the reason.
  return await readBoundedBody(response.clone(), MAX_AGENT_FAILURE_BODY_BYTES, NOT_ANSWERING_BODY_TIMEOUT_MS) === 'Unauthorized';
}

/**
 * How far off the agent's clock is, as "30 seconds behind" or "2 minutes ahead of", when that is why it refused the
 * manager's token. Null when the clock can't be the reason. The time comes from the standard Date header, which agents
 * of every version send.
 *
 * @param signingStartedAt when the manager began to sign the token, in epoch milliseconds
 */
export async function clockRefusal(response: Response, signingStartedAt: number): Promise<string | null> {
  // An answer with an Age header comes from a cache, so its Date is not the agent's present time.
  if (response.status !== 401 || response.headers.has('Age')) return null;
  const agentTime = Date.parse(response.headers.get('Date') ?? '');
  if (Number.isNaN(agentTime)) return null;
  const clock = clockDifference(agentTime, signingStartedAt);
  return clock && await isAgentRefusal(response) ? clock : null;
}

/**
 * The agent wrote its time somewhere between the signing and now. Each direction is measured from the end that gives the
 * smaller difference, so a slow connection never looks like a wrong clock.
 */
function clockDifference(agentTime: number, signingStartedAt: number): string | null {
  // The header and the token both carry whole seconds.
  const behind = Math.floor(signingStartedAt / 1000) - agentTime / 1000;
  const ahead = agentTime / 1000 - Math.floor(Date.now() / 1000);
  if (behind > AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS) return `${duration(behind)} behind`;
  if (ahead >= AGENT_TOKEN_LIFETIME_SECONDS + AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS) return `${duration(ahead)} ahead of`;
  return null;
}
