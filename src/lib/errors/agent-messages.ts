import type { ComposeWaitedFor } from '@homelab-manager/agent/types/protocol';

export const UNREADABLE_AGENT_REPLY_MESSAGE =
  'The agent sent a reply the dashboard could not read. On the Hosts page, check that the agent is up to date and that its address leads to the agent and not to a proxy or login page.';

export const UNREADABLE_AGENT_ACTION_REPLY_MESSAGE =
  'The agent sent a reply the dashboard could not read, so the action may or may not have run. Check the container or stack before trying again. If this keeps happening, check on the Hosts page that the agent is up to date.';

export const BROKEN_AGENT_ACTION_CONNECTION_MESSAGE =
  'The connection to the agent broke before it answered, so the action may or may not have run. Check the container or stack before trying again.';

export function hostNotAnsweringMessage(hostName: string): string {
  return `${hostName} is not answering, so nothing was started. Check that it is on, then try again.`;
}

export const REPLACING_CONTAINER_MESSAGE = 'A container is being replaced. Stopping now could leave it off.';

export const DEPLOY_ALREADY_ENDED_MESSAGE = 'Too late to cancel, this deploy has already finished.';

export const PUSH_ALREADY_STARTED_MESSAGE = 'Too late to cancel, this push no longer waits.';

export const CANCEL_FAILED_MESSAGE = 'The deploy could not be cancelled. Try again.';

/** `waitedFor` is missing when the deploy was cancelled before it touched any container. */
export function cancelledDeployMessage(waitedFor?: ComposeWaitedFor): string {
  if (!waitedFor) return 'Cancelled. Your containers were not changed.';
  const { service, healthCheck } = waitedFor;
  const reason = healthCheck ? `while ${service} was waiting for its health check` : `while waiting for ${service} to finish`;
  const stillRunning = healthCheck ? '' : ' It is still running.';
  return `Cancelled ${reason}.${stillRunning} Some containers may be off. Deploy again to finish.`;
}

/** One wording for every site that can find no keypair for a host: the keypair dialog and remove-and-re-add are the only fixes. */
export function missingAgentKeypairMessage(hostName: string): string {
  return `The manager has no keypair for host "${hostName}", so it cannot sign requests to it. `
    + "Rotate the keypair from this host's keypair dialog, or remove and re-add the host.";
}

/** Typed so a caller can carry the `no_keypair` reason without matching on this message. */
export class MissingAgentKeypairError extends Error {
  readonly code = 'no_keypair' as const;

  constructor(hostName: string) {
    super(missingAgentKeypairMessage(hostName));
    this.name = 'MissingAgentKeypairError';
  }
}

export function missingAgentKeypairError(hostName: string): MissingAgentKeypairError {
  return new MissingAgentKeypairError(hostName);
}
