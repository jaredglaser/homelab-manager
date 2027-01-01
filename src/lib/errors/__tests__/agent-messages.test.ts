import { describe, it, expect } from 'bun:test';
import {
  CANCEL_BLOCKED_MESSAGES,
  CANCEL_FAILED_MESSAGE,
  DEPLOY_ALREADY_ENDED_MESSAGE,
  hostNotAnsweringMessage,
  missingAgentKeypairError,
  missingAgentKeypairMessage,
  PUSH_ALREADY_STARTED_MESSAGE,
  UNREADABLE_AGENT_ACTION_REPLY_MESSAGE,
  UNREADABLE_AGENT_REPLY_MESSAGE,
} from '../agent-messages';

describe('hostNotAnsweringMessage', () => {
  it('says that nothing was started and what to check', () => {
    expect(hostNotAnsweringMessage('nas01')).toBe(
      'nas01 is not answering, so nothing was started. Check that it is on, then try again.',
    );
  });
});

describe('missingAgentKeypairMessage', () => {
  it('names the host and the two controls that fix it', () => {
    expect(missingAgentKeypairMessage('media-server')).toBe(
      'The manager has no keypair for host "media-server", so it cannot sign requests to it. '
        + "Rotate the keypair from this host's keypair dialog, or remove and re-add the host.",
    );
  });

  it('carries the no_keypair code so the UI does not have to match the message', () => {
    const err = missingAgentKeypairError('media-server');
    expect(err.code).toBe('no_keypair');
    expect(err.message).toBe(missingAgentKeypairMessage('media-server'));
  });
});

describe('a reply the dashboard could not read', () => {
  it('says what to check after a read', () => {
    expect(UNREADABLE_AGENT_REPLY_MESSAGE).toBe(
      'The agent sent a reply the dashboard could not read. On the Hosts page, check that the agent is up to date and that its address leads to the agent and not to a proxy or login page.',
    );
  });

  it('says that an action may have run', () => {
    expect(UNREADABLE_AGENT_ACTION_REPLY_MESSAGE).toBe(
      'The agent sent a reply the dashboard could not read, so the action may or may not have run. Check the container or stack before trying again. If this keeps happening, check on the Hosts page that the agent is up to date.',
    );
  });
});

describe('cancelling a deploy', () => {
  it('says why it is not possible now, or came too late', () => {
    expect(CANCEL_BLOCKED_MESSAGES).toEqual({
      starting: 'Containers are being started. Wait a moment, then try again.',
      replacing: 'A container is being replaced. Stopping now could leave it off.',
      must_finish: 'You can cancel once a container that runs once, such as a migration, has finished. To end the deploy now, stop the container it is waiting for on the Containers tab.',
    });
    expect(DEPLOY_ALREADY_ENDED_MESSAGE).toBe('Too late to cancel, this deploy has already finished.');
    expect(PUSH_ALREADY_STARTED_MESSAGE).toBe('Too late to cancel, this push no longer waits.');
    expect(CANCEL_FAILED_MESSAGE).toBe('The deploy could not be cancelled. Try again.');
  });
});
