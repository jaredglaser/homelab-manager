import { describe, expect, it } from 'bun:test';
import type { ComposeContainerProgress, ComposeImageProgress } from '@homelab-manager/agent/types/protocol';
import type { DeployProgress } from '@/lib/channels/deploy-progress';
import {
  containerProgressText,
  deployStepText,
  formatDownloadSize,
  formatElapsed,
  hiddenText,
  imageProgressText,
  outdatedAgentText,
  stillText,
} from '@/lib/stacks/deploy-progress-text';

const image = (fields: Partial<ComposeImageProgress>): ComposeImageProgress =>
  ({ name: 'plex:1', state: 'downloading', bytes: 214e6, totalBytes: 497e6, fraction: 0.4, stillMs: 0, ...fields });
const progress = (fields: Partial<DeployProgress>): DeployProgress =>
  ({ phase: null, elapsedMs: 0, agentOutdated: false, images: [], containers: [], lines: [], ...fields });

describe('the texts of a running deploy', () => {
  it.each([
    [progress({ phase: 'pull' }), 'Downloading images'],
    [progress({ phase: 'prepare' }), 'Starting containers'],
    [progress({ phase: 'up' }), 'Starting containers'],
    [progress({}), 'Deploy in progress'],
    [progress({ phase: 'up', agentOutdated: true }), 'Deploy in progress'],
    [null, 'Deploy in progress'],
  ])('name the step (%#)', (state, text) => {
    expect(deployStepText(state, 'deploy')).toBe(text);
  });

  it('name a teardown and an old agent', () => {
    expect(deployStepText(progress({ phase: 'down' }), 'teardown')).toBe('Teardown in progress');
    expect(outdatedAgentText('nas01')).toBe('Update the agent on nas01 to see progress here.');
  });

  it.each([
    [image({}), '214 MB of 497 MB'],
    [image({ totalBytes: null }), '214 MB'],
    [image({ bytes: 0, totalBytes: null }), 'Downloading'],
    [image({ state: 'waiting', bytes: 0, totalBytes: null }), 'Waiting to download'],
    [image({ state: 'waiting', bytes: 4e6, totalBytes: 9e6 }), '4 MB of 9 MB'],
    [image({ state: 'unpacking' }), 'Unpacking'],
    [image({ state: 'downloaded' }), 'Downloaded'],
    [image({ state: 'failed' }), 'Download failed'],
    [image({ state: 'hidden' }), 'Downloading'],
  ])('say how far an image is (%#)', (state, text) => {
    expect(imageProgressText(state)).toBe(text);
  });

  it('say that a download stands still after a minute, and never while nobody can tell', () => {
    expect(stillText(image({ stillMs: 59_999 }))).toBeNull();
    expect(stillText(image({ stillMs: 60_000 }))).toBe('No progress for 1 min');
    expect(stillText(image({ state: 'waiting', stillMs: 4.9 * 60_000 }))).toBe('No progress for 4 min');
    for (const state of ['hidden', 'unpacking', 'downloaded', 'failed'] as const) expect(stillText(image({ state, stillMs: 600_000 }))).toBeNull();
  });

  it('say after a minute that Docker hides the progress', () => {
    expect(hiddenText(image({ state: 'hidden', stillMs: 59_000 }))).toBeNull();
    expect(hiddenText(image({ state: 'hidden', stillMs: 60_000 }))).toBe('Docker does not show the progress of this download');
    expect(hiddenText(image({ state: 'downloading', stillMs: 60_000 }))).toBeNull();
  });

  it('say what a container does', () => {
    const states: [ComposeContainerProgress['state'], string][] = [
      ['not_started', 'Not started yet'],
      ['replacing', 'Being replaced'],
      ['starting', 'Starting'],
      ['waiting_healthy', 'Waiting for its health check, 1m 20s'],
      ['waiting_finished', 'Waiting until it has finished, 1m 20s'],
      ['started', 'Started'],
      ['running', 'Already running'],
      ['healthy', 'Healthy'],
      ['finished', 'Finished'],
      ['removing', 'Being removed'],
      ['removed', 'Removed'],
      ['failed', 'Failed'],
    ];
    for (const [state, text] of states) expect(containerProgressText({ name: 'db', state, sinceMs: 80_000 })).toBe(text);
  });

  it('write times and sizes', () => {
    expect([0, 45_900, 134_000, 542_000, 3_900_000].map(formatElapsed)).toEqual(['0s', '45s', '2m 14s', '9m 02s', '1h 05m']);
    expect([405, 999_999, 12_418_316, 1_420_000_000].map(formatDownloadSize)).toEqual(['0 kB', '999 kB', '12 MB', '1.42 GB']);
  });
});
