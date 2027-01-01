import { AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS, AGENT_TOKEN_LIFETIME_SECONDS } from '@homelab-manager/agent/types';

const UNITS = [
  { name: 'days', seconds: 86_400 },
  { name: 'hours', seconds: 3600 },
  { name: 'minutes', seconds: 60 },
] as const;

function duration(seconds: number): string {
  const unit = UNITS.find((candidate) => seconds >= 2 * candidate.seconds);
  return unit ? `${Math.round(seconds / unit.seconds)} ${unit.name}` : `${seconds} seconds`;
}

/**
 * How far off the agent's clock is, as "30 seconds behind" or "2 minutes ahead of", when that is why it refused the
 * manager's token. Null when the clock can't be the reason. The time comes from the standard Date header, which agents
 * of every version send.
 */
export function clockRefusal(response: Response): string | null {
  if (response.status !== 401) return null;
  const agentTime = Date.parse(response.headers.get('Date') ?? '');
  if (Number.isNaN(agentTime)) return null;
  // The header and the token both carry whole seconds.
  const ahead = agentTime / 1000 - Math.floor(Date.now() / 1000);
  if (ahead < -AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS) return `${duration(-ahead)} behind`;
  if (ahead >= AGENT_TOKEN_LIFETIME_SECONDS + AGENT_TOKEN_CLOCK_TOLERANCE_SECONDS) return `${duration(ahead)} ahead of`;
  return null;
}
