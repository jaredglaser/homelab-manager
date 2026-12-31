import { describe, it, expect } from 'bun:test';
import {
  hostNotAnsweringMessage,
  missingAgentKeypairError,
  missingAgentKeypairMessage,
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
