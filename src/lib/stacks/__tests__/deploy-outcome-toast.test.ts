import { describe, test, expect } from 'bun:test';
import {
  createDeployToastGate,
  formatDeployOutcome,
  formatDriftResolutionOutcome,
  MAX_MESSAGE_LENGTH,
  truncateDeployMessage,
} from '@/lib/stacks/deploy-outcome-toast';

describe('formatDeployOutcome', () => {
  test('returns null for pending status', () => {
    expect(formatDeployOutcome({ host: 'alpha', stack: 'plex', action: 'deploy', status: 'pending', trigger: 'ui' })).toBeNull();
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

  test('takes the last non-empty line when the status is failed', () => {
    expect(truncateDeployMessage('first line\nsecond line\n\n  \nlast line\n', 'failed')).toBe('last line');
  });

  test('takes the last non-empty line of a failed run split on carriage returns and CRLF', () => {
    expect(truncateDeployMessage('pulling 50%\rpulling 100%\r\ndone\r\n', 'failed')).toBe('done');
  });

  test('keeps the end of a long last line behind an ellipsis, where the daemon puts the cause', () => {
    const raw = `Error response from daemon: ${'driver failed programming external connectivity, '.repeat(6)}Bind for 0.0.0.0:80 failed: port is already allocated`;
    const result = truncateDeployMessage(raw, 'failed');
    expect(result).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(result.startsWith('...')).toBe(true);
    expect(result.endsWith('Bind for 0.0.0.0:80 failed: port is already allocated')).toBe(true);
  });

  test('keeps the head of a long first line for an outcome that is not failed', () => {
    expect(truncateDeployMessage(`${'a'.repeat(150)}${'b'.repeat(150)}`, 'succeeded')).toBe(`${'a'.repeat(150)}${'b'.repeat(MAX_MESSAGE_LENGTH - 150)}`);
  });

  test('does not start a failed tail on half a surrogate pair', () => {
    const raw = `${'x'.repeat(50)}\u{1F600}${'y'.repeat(MAX_MESSAGE_LENGTH - 4)}`;
    const result = truncateDeployMessage(raw, 'failed');
    expect(result).toBe(`...${'y'.repeat(MAX_MESSAGE_LENGTH - 4)}`);
    expect(result).not.toMatch(/[\udc00-\udfff]/);
  });

  test.each([['a null', '\u0000'], ['a bell', '\u0007'], ['an ANSI reset', '\u001b[0m'], ['an ANSI colour and reset', '\u001b[31m\u001b[0m']])(
    'skips a last line that is only %s',
    (_name, junk) => {
      expect(truncateDeployMessage(`Error response from daemon: denied\n${junk}\n${junk}`, 'failed')).toBe('Error response from daemon: denied');
    },
  );

  test('strips an ANSI colour from the chosen line of a failed run', () => {
    expect(truncateDeployMessage('\u001b[31mError: denied\u001b[0m', 'failed')).toBe('Error: denied');
  });

  test('gives an empty string for a failed message with only blank lines', () => {
    expect(truncateDeployMessage('\n  \n', 'failed')).toBe('');
  });

  test.each(['succeeded', 'no_change', 'queued'] as const)('keeps the first line for a %s outcome', (status) => {
    expect(truncateDeployMessage('first line\nlast line', status)).toBe('first line');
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
  test('reports a failed deploy as an error instead of claiming the drift was resolved', () => {
    const toast = formatDriftResolutionOutcome('alpha', 'plex', {
      recoveryCommitSha: 'abc1234def5678',
      deployStatus: 'failed',
    });
    expect(toast.severity).toBe('error');
    expect(toast.message).toBe('Deploy of alpha/plex failed. Host copy archived in abc1234.');
  });

  test('reports a succeeded deploy as success and names the archive commit', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: 'abc1234def5678', deployStatus: 'succeeded' }),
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
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: 'succeeded' }),
    ).toEqual({ message: 'Deploy of alpha/plex succeeded', severity: 'success' });
  });

  test('reports a queued deploy as info', () => {
    const toast = formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: 'queued' });
    expect(toast.severity).toBe('info');
    expect(toast.message).toContain('queued behind an active deploy');
  });

  test('reports a non-terminal deploy without claiming it finished', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: 'abc1234def5678', deployStatus: 'in_progress' }),
    ).toEqual({
      message: 'Drift resolution for alpha/plex is still deploying. Host copy archived in abc1234.',
      severity: 'info',
    });
  });

  test('reports success for a resolution that runs no deploy', () => {
    expect(
      formatDriftResolutionOutcome('alpha', 'grafana', { recoveryCommitSha: 'abc1234def5678', deployStatus: null }),
    ).toEqual({ message: 'Resolved drift for alpha/grafana. Host copy archived in abc1234.', severity: 'success' });
  });

  test('omits the archive clause when the resolution archived nothing', () => {
    expect(formatDriftResolutionOutcome('alpha', 'plex', { recoveryCommitSha: null, deployStatus: null })).toEqual({
      message: 'Resolved drift for alpha/plex',
      severity: 'success',
    });
  });
});
