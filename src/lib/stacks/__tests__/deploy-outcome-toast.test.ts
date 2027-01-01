import { describe, test, expect } from 'bun:test';
import {
  createDeployToastGate,
  failedDeployReason,
  formatDeployOutcome,
  formatDriftResolutionOutcome,
  MAX_MESSAGE_LENGTH,
  NO_READABLE_OUTPUT_REASON,
  truncateDeployMessage,
} from '@/lib/stacks/deploy-outcome-toast';
import { IMAGE_BUILD_REFUSED } from '@homelab-manager/agent/types/protocol';
import { foreignEnvFileMessage } from '@/lib/errors/agent-route-failure-copy';

const ID = '62de9256442248b2cf9c19794bd6508151a38f8bf2be5f9d779c26628a3678a4';
const NETWORK_ERROR = `Error response from daemon: failed to set up container networking: driver failed programming external connectivity on endpoint shop-app-1 (${ID}): `;
const FORBIDDEN_PAGE = '<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>\n\n';
const IMAGE_NOT_FOUND = `Image busybx:latest Pulling
 Image busybx:latest Error failed to resolve reference "docker.io/library/busybx:latest": docker.io/library/busybx:latest: not found
Error response from daemon: failed to resolve reference "docker.io/library/busybx:latest": docker.io/library/busybx:latest: not found`;
const BUILD_REFUSED = ` Image shop-app Building
#1 [internal] load local bake definitions
#1 DONE 0.0s

#2 [internal] booting buildkit
#2 ERROR: Error response from daemon: ${FORBIDDEN_PAGE}------
 > [internal] booting buildkit:
------
Error response from daemon: ${FORBIDDEN_PAGE}`;

describe('failedDeployReason', () => {
  const CANNOT_BUILD =
    "Homelab Manager can't build images. Build the image on the host yourself and use image: instead of build: in the compose file. If you'd like this feature, open an issue on GitHub.";
  const usedPort = (port: number) =>
    `Port ${port} is already in use on nas01. Choose another port in the compose file, or stop what uses it, then deploy again.`;

  test.each([
    ['the socket proxy refuses it', BUILD_REFUSED],
    ['it finds no Dockerfile', ' Image shop-app Building \n#3 transferring dockerfile: 2B done\nfailed to solve: failed to read dockerfile: open Dockerfile: no such file or directory\n'],
    ['only one of two images is built', ' Image shop-a Building\n Image shop-b Building\n Image shop-a Built\nfailed to solve: process "/bin/sh -c make" did not complete successfully: exit code: 2'],
  ])('says that the app cannot build images when a build starts and %s', (_case, output) => {
    expect(failedDeployReason(output, 'nas01')).toBe(CANNOT_BUILD);
  });

  test('shows the refusal of the agent, not the failed download before it', () => {
    const output = `Image shop:1 Pulling
Error response from daemon: pull access denied for shop
Image shop:1 would have to be built.

${IMAGE_BUILD_REFUSED}
`;
    expect(failedDeployReason(output, 'nas01')).toBe(CANNOT_BUILD);
  });

  test.each([
    [
      'an image that does not exist',
      " Image busybx:latest Pulling \n Image alpine:3.19 Pulling \n Image busybx:latest Error pull access denied for busybx\n Image alpine:3.19 Interrupted \nError response from daemon: pull access denied for busybx\nError response from daemon: No such image: alpine:3.19\n",
      'Error response from daemon: pull access denied for busybx',
    ],
    [
      'an image a registry refuses, with the error on two lines',
      ' Image ghcr.io/me/ap:latest Error error from registry: denied\ndenied\n Image shop Interrupted \nError response from daemon: error from registry: denied\ndenied\nError response from daemon: No such image: shop:latest\n',
      'Error response from daemon: error from registry: denied',
    ],
  ])('does not blame the interrupted pull of a good image for %s', (_case, output, reason) => {
    expect(failedDeployReason(output, 'nas01')).toBe(reason);
  });

  test('names a missing image when no pull was interrupted', () => {
    expect(failedDeployReason('Error response from daemon: No such image: shop:latest', 'nas01')).toBe('Error response from daemon: No such image: shop:latest');
  });

  test('shows an error of Docker whole when it goes on over several lines', () => {
    const output = ' Container shop-app-1 Creating\nError response from daemon: invalid config for network shop_default: invalid endpoint settings:\nno configured subnet contains IP address 10.9.9.9\n';
    expect(failedDeployReason(output, 'nas01')).toBe(
      'Error response from daemon: invalid config for network shop_default: invalid endpoint settings: no configured subnet contains IP address 10.9.9.9',
    );
  });

  test('takes the last non-empty line', () => {
    expect(failedDeployReason('first line\nsecond line\n\n  \nlast line\n', 'alpha')).toBe('last line');
  });

  test('takes the last non-empty line split on carriage returns and CRLF', () => {
    expect(failedDeployReason('pulling 50%\rpulling 100%\r\ndone\r\n', 'alpha')).toBe('done');
  });

  test('keeps the end of a long last line behind an ellipsis, where the daemon puts the cause', () => {
    const raw = `Error response from daemon: ${'driver failed programming external connectivity, '.repeat(6)}exec: "nosuch": executable file not found in $PATH`;
    const result = failedDeployReason(raw, 'alpha');
    expect(result.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(result).toMatch(/^\.\.\.(driver|failed|programming|external|connectivity,) /);
    expect(result.endsWith('exec: "nosuch": executable file not found in $PATH')).toBe(true);
  });

  test('does not start a failed tail on half a surrogate pair', () => {
    const raw = `${'x'.repeat(50)}\u{1F600}${'y'.repeat(MAX_MESSAGE_LENGTH - 4)}`;
    const result = failedDeployReason(raw, 'alpha');
    expect(result).toBe(`...${'y'.repeat(MAX_MESSAGE_LENGTH - 4)}`);
    expect(result).not.toMatch(/[\udc00-\udfff]/);
  });

  test.each([['a null', '\u0000'], ['a bell', '\u0007'], ['an ANSI reset', '\u001b[0m'], ['an ANSI colour and reset', '\u001b[31m\u001b[0m']])(
    'skips a last line that is only %s',
    (_name, junk) => {
      expect(failedDeployReason(`Error response from daemon: denied\n${junk}\n${junk}`, 'alpha')).toBe('Error response from daemon: denied');
    },
  );

  test('strips an ANSI colour from the chosen line', () => {
    expect(failedDeployReason('\u001b[31mError: denied\u001b[0m', 'alpha')).toBe('Error: denied');
  });

  test('shows the real reason when the build worked and a later step failed', () => {
    const output = ' Image shop-app Building\n Image shop-app Built\n Container shop-app-1 Starting\nError response from daemon: no such device';
    expect(failedDeployReason(output, 'nas01')).toBe('Error response from daemon: no such device');
  });

  test('does not blame a build when the socket proxy refuses something else', () => {
    expect(failedDeployReason(` Container shop-app-1 Creating\nError response from daemon: ${FORBIDDEN_PAGE}`, 'nas01')).toBe('Error response from daemon: 403 Forbidden Request forbidden by administrative rules.');
  });

  test.each([
    [3001, `${NETWORK_ERROR}Bind for 0.0.0.0:3001 failed: port is already allocated`],
    [3001, `${NETWORK_ERROR}Bind for :::3001 failed: port is already allocated`],
    [3055, `${NETWORK_ERROR}failed to bind host port 0.0.0.0:3055/tcp: address already in use`],
    [3056, `${NETWORK_ERROR}failed to bind host port [::]:3056/udp: address already in use`],
    [8080, `${NETWORK_ERROR}failed to bind host port for 0.0.0.0:8080:172.17.0.2:80/tcp: address already in use`],
    [8443, 'Error response from daemon: driver failed: Error starting userland proxy: listen tcp4 0.0.0.0:8443: bind: address already in use'],
    [8443, 'Error response from daemon: driver failed: Error starting userland proxy: listen tcp6 [::]:8443: bind: address already in use'],
  ])('names the used port %i and the host for "%s"', (port, line) => {
    expect(failedDeployReason(` Container shop-app-1 Starting\n${line}\n`, 'nas01')).toBe(usedPort(port));
  });

  test('keeps the message of Docker for an address in use that is not a port', () => {
    const line = 'Error response from daemon: failed to set up container networking: Address already in use';
    expect(failedDeployReason(line, 'nas01')).toBe(line);
  });

  test('points to the history when no line can be read', () => {
    const reason = 'Open this deploy in the history to see its output.';
    expect(failedDeployReason('<html><body>\n</body></html>\n', 'nas01')).toBe(reason);
    expect(failedDeployReason('\n  \n------\n', 'nas01')).toBe(reason);
    const outcome = { host: 'nas01', stack: 'shop', action: 'deploy', status: 'failed', trigger: 'ui', message: '</body></html>' } as const;
    expect(formatDeployOutcome(outcome)?.message).toBe(`Deploy of nas01/shop failed. ${reason}`);
  });

  test('removes HTML tags and keeps other text in angle brackets', () => {
    expect(failedDeployReason('unexpected: <html><body><h1>503 Service Unavailable</h1> No server is available. </body></html>', 'nas01'))
      .toBe('unexpected: 503 Service Unavailable No server is available.');
    expect(failedDeployReason('invalid mount: use <source>:<target>', 'nas01')).toBe('invalid mount: use <source>:<target>');
  });

  test('shortens a 64-character ID to the 12 characters that Docker shows', () => {
    expect(failedDeployReason(`The container name "/web" is already in use by container "${ID}".`, 'nas01'))
      .toBe('The container name "/web" is already in use by container "62de92564422".');
  });

  test('shows the reason of Docker for a misspelled image name', () => {
    expect(failedDeployReason(IMAGE_NOT_FOUND, 'nas01'))
      .toBe('Error response from daemon: failed to resolve reference "docker.io/library/busybx:latest": docker.io/library/busybx:latest: not found');
  });

  test('keeps the text about an .env file of the user whole', () => {
    expect(failedDeployReason(foreignEnvFileMessage('nas01'), 'nas01')).toBe(foreignEnvFileMessage('nas01'));
  });

  test.each([BUILD_REFUSED, IMAGE_NOT_FOUND, `${NETWORK_ERROR}Bind for 0.0.0.0:3001 failed: port is already allocated`, '</html>', 'one two '.repeat(80)])(
    'comes back unchanged when it is applied to its own result',
    (output) => {
      const once = failedDeployReason(output, 'nas01');
      expect(failedDeployReason(once, 'nas01')).toBe(once);
    },
  );

  test.each([
    ['Image update', 'update', 'ui'],
    ['Rollback', 'deploy', 'manual_rollback'],
    ['Teardown', 'teardown', 'ui'],
  ] as const)('gives the reason after the name of a failed %s', (name, action, trigger) => {
    const outcome = { host: 'nas01', stack: 'shop', action, trigger, status: 'failed' } as const;
    expect(formatDeployOutcome({ ...outcome, message: BUILD_REFUSED })?.message).toBe(`${name} of nas01/shop failed: ${CANNOT_BUILD}`);
    expect(formatDeployOutcome({ ...outcome, message: '</html>' })?.message).toBe(`${name} of nas01/shop failed. ${NO_READABLE_OUTPUT_REASON}`);
  });
});

describe('formatDeployOutcome', () => {
  test('returns null for pending status', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'pending', trigger: 'ui' })).toBeNull();
  });

  test('returns null for a cancelled deploy', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'cancelled', trigger: 'ui' })).toBeNull();
  });

  test('returns null for in_progress status', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'in_progress', trigger: 'ui' })).toBeNull();
  });

  test('returns null for no_change with a git_push trigger', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'no_change', trigger: 'git_push' })).toBeNull();
  });

  test('returns null for no_change with a manual_rollback trigger', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'no_change', trigger: 'manual_rollback' })).toBeNull();
  });

  test('returns an info toast for no_change with a ui trigger', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'no_change', trigger: 'ui' })).toEqual({
      message: 'No changes detected for alpha/plex',
      severity: 'info',
    });
  });

  test('formats a successful ui deploy', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'succeeded', trigger: 'ui' })).toEqual({
      message: 'Deploy of alpha/plex succeeded',
      severity: 'success',
    });
  });

  test('formats a successful teardown', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'teardown', status: 'succeeded', trigger: 'ui' })).toEqual({
      message: 'Teardown of alpha/plex succeeded',
      severity: 'success',
    });
  });

  test('formats a successful rollback', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'succeeded', trigger: 'manual_rollback' })).toEqual({
      message: 'Rollback of alpha/plex succeeded',
      severity: 'success',
    });
  });

  test('formats a successful git-push deploy with the "(git push)" suffix', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'succeeded', trigger: 'git_push' })).toEqual({
      message: 'Deploy of alpha/plex (git push) succeeded',
      severity: 'success',
    });
  });

  test('formats a failed ui deploy without a message', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'ui' })).toEqual({
      message: 'Deploy of alpha/plex failed',
      severity: 'error',
    });
  });

  test('formats a failed ui deploy with a message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'ui', message: 'image not found',
    })).toEqual({
      message: 'Deploy of alpha/plex failed: image not found',
      severity: 'error',
    });
  });

  test('formats a failed rollback with a message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'manual_rollback', message: 'agent unreachable',
    })).toEqual({
      message: 'Rollback of alpha/plex failed: agent unreachable',
      severity: 'error',
    });
  });

  test('formats a failed teardown with a message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'teardown', status: 'failed', trigger: 'ui', message: 'compose down failed',
    })).toEqual({
      message: 'Teardown of alpha/plex failed: compose down failed',
      severity: 'error',
    });
  });

  test('formats a successful update', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'update', status: 'succeeded', trigger: 'ui' })).toEqual({
      message: 'Image update of alpha/plex succeeded',
      severity: 'success',
    });
  });

  test('formats a failed update with a message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'update', status: 'failed', trigger: 'ui', message: 'pull failed: image not found',
    })).toEqual({
      message: 'Image update of alpha/plex failed: pull failed: image not found',
      severity: 'error',
    });
  });

  test('formats a failed update without a message', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'update', status: 'failed', trigger: 'ui' })).toEqual({
      message: 'Image update of alpha/plex failed',
      severity: 'error',
    });
  });

  test('formats a failed git-push deploy with the "(git push)" suffix and a message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'git_push', message: 'image not found',
    })).toEqual({
      message: 'Deploy of alpha/plex (git push) failed: image not found',
      severity: 'error',
    });
  });

  test('treats a null message the same as no message', () => {
    expect(formatDeployOutcome({
      host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'ui', message: null,
    })).toEqual({
      message: 'Deploy of alpha/plex failed',
      severity: 'error',
    });
  });

  test('shows the last non-empty line of a failed run, cut to the length limit', () => {
    const raw = 'Container app Pulling\n' + 'x'.repeat(250) + '\n\n  \n';
    const result = formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'ui', message: raw });
    expect(result?.message).toBe(`Deploy of alpha/plex failed: ...${'x'.repeat(MAX_MESSAGE_LENGTH - 3)}`);
  });

  test('shows the real error at the end of a compose pull log', () => {
    const raw = ' Container app Pulling\n Container app Pulled\nError response from daemon: pull access denied for foo/bar';
    const result = formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'failed', trigger: 'ui', message: raw });
    expect(result?.message).toBe('Deploy of alpha/plex failed: Error response from daemon: pull access denied for foo/bar');
  });
});

describe('truncateDeployMessage', () => {
  test('returns short messages unchanged', () => {
    expect(truncateDeployMessage('short message')).toBe('short message');
  });

  test('takes only the first line', () => {
    expect(truncateDeployMessage('first line\nsecond line\nthird line')).toBe('first line');
  });

  test('stops at a bare carriage return (compose progress output uses \\r without \\n)', () => {
    expect(truncateDeployMessage('pulling 50%\rpulling 100%\rdone')).toBe('pulling 50%');
  });

  test('keeps the head of a long first line for an outcome that is not failed', () => {
    expect(truncateDeployMessage(`${'a'.repeat(150)}${'b'.repeat(150)}`)).toBe(`${'a'.repeat(150)}${'b'.repeat(MAX_MESSAGE_LENGTH - 150)}`);
  });

  test('stops at the first line of CRLF-delimited text', () => {
    expect(truncateDeployMessage('first line\r\nsecond line')).toBe('first line');
  });

  test('strips control characters including embedded nulls', () => {
    const raw = 'bad' + String.fromCharCode(0) + 'value' + String.fromCharCode(1) + 'here';
    expect(truncateDeployMessage(raw)).toBe('badvaluehere');
  });

  test('truncates to the length limit', () => {
    const result = truncateDeployMessage('x'.repeat(300));
    expect(result).toBe('x'.repeat(MAX_MESSAGE_LENGTH));
  });

  test('does not split a surrogate pair at the length limit', () => {
    const raw = 'x'.repeat(MAX_MESSAGE_LENGTH - 1) + '\u{1F600}' + 'y'.repeat(10);
    expect(truncateDeployMessage(raw)).toBe('x'.repeat(MAX_MESSAGE_LENGTH - 1));
  });

  test('is idempotent for an already-truncated message', () => {
    const once = truncateDeployMessage('x'.repeat(300));
    expect(truncateDeployMessage(once)).toBe(once);
  });
});

describe('createDeployToastGate', () => {
  test('shouldToast returns true the first time a deployId is seen', () => {
    const gate = createDeployToastGate();
    expect(gate.shouldToast(1)).toBe(true);
  });

  test('shouldToast returns false on subsequent calls for the same deployId', () => {
    const gate = createDeployToastGate();
    expect(gate.shouldToast(1)).toBe(true);
    expect(gate.shouldToast(1)).toBe(false);
    expect(gate.shouldToast(1)).toBe(false);
  });

  test('tracks each deployId independently', () => {
    const gate = createDeployToastGate();
    expect(gate.shouldToast(1)).toBe(true);
    expect(gate.shouldToast(2)).toBe(true);
    expect(gate.shouldToast(1)).toBe(false);
    expect(gate.shouldToast(2)).toBe(false);
  });

  test('claim is an alias for shouldToast: pre-claiming suppresses a later shouldToast call', () => {
    const gate = createDeployToastGate();
    expect(gate.claim(5)).toBe(true);
    expect(gate.shouldToast(5)).toBe(false);
  });

  test('release undoes a claim so a later shouldToast can fire again', () => {
    const gate = createDeployToastGate();
    expect(gate.claim(7)).toBe(true);
    gate.release(7);
    expect(gate.shouldToast(7)).toBe(true);
  });

  test('release of an unknown deployId is a no-op', () => {
    const gate = createDeployToastGate();
    gate.release(99);
    expect(gate.shouldToast(99)).toBe(true);
  });

  test('factory instances are independent of each other and of the singleton', () => {
    const gateA = createDeployToastGate();
    const gateB = createDeployToastGate();
    expect(gateA.shouldToast(1)).toBe(true);
    expect(gateB.shouldToast(1)).toBe(true);
  });
});

describe('formatDriftResolutionOutcome', () => {
  test('says why the deploy failed and ends the reason with one period before the archive', () => {
    const result = { recoveryCommitSha: 'abc1234def5678', deployStatus: 'failed' } as const;
    expect(formatDriftResolutionOutcome('alpha', 'plex', { ...result, deployLogs: BUILD_REFUSED }).message).toBe(
      `Deploy of alpha/plex failed: ${failedDeployReason(BUILD_REFUSED, 'alpha')} Host copy archived in abc1234.`,
    );
    expect(formatDriftResolutionOutcome('alpha', 'plex', { ...result, deployLogs: IMAGE_NOT_FOUND }).message).toBe(
      `Deploy of alpha/plex failed: ${failedDeployReason(IMAGE_NOT_FOUND, 'alpha')}. Host copy archived in abc1234.`,
    );
  });

  test('reports a failed deploy as an error instead of claiming the drift was resolved', () => {
    const toast = formatDriftResolutionOutcome('alpha', 'plex', {
      recoveryCommitSha: 'abc1234def5678',
      deployStatus: 'failed',
      deployLogs: null,
    });
    expect(toast.severity).toBe('error');
    expect(toast.message).toBe('Deploy of alpha/plex failed. Host copy archived in abc1234.');
  });

  test('reports a succeeded deploy as success and names the archive commit', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: 'abc1234def5678', deployStatus: 'succeeded', deployLogs: null }),
    ).toEqual({ message: 'Deploy of alpha/plex succeeded. Host copy archived in abc1234.', severity: 'success' });
  });

  test('formats a queued git-push deploy with host/stack and the suffix', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'queued', trigger: 'git_push' })).toEqual({
      message: 'Deploy of alpha/plex (git push) queued behind an active deploy',
      severity: 'info',
    });
  });

  test('reports a terminal deploy with no recovery commit without a dangling separator', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: 'succeeded', deployLogs: null }),
    ).toEqual({ message: 'Deploy of alpha/plex succeeded', severity: 'success' });
  });

  test('reports a queued deploy as info', () => {
    const toast = formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: 'queued', deployLogs: null });
    expect(toast.severity).toBe('info');
    expect(toast.message).toContain('queued behind an active deploy');
  });

  test('reports a non-terminal deploy without claiming it finished', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: 'abc1234def5678', deployStatus: 'in_progress', deployLogs: null }),
    ).toEqual({
      message: 'Drift resolution for alpha/plex is still deploying. Host copy archived in abc1234.',
      severity: 'info',
    });
  });

  test('reports success for a resolution that runs no deploy', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'grafana', { recoveryCommitSha: 'abc1234def5678', deployStatus: null, deployLogs: null }),
    ).toEqual({ message: 'Resolved drift for alpha/grafana. Host copy archived in abc1234.', severity: 'success' });
  });

  test('omits the archive clause when the resolution archived nothing', () => {
    expect(formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: null, deployLogs: null })).toEqual({
      message: 'Resolved drift for alpha/plex',
      severity: 'success',
    });
  });
});
