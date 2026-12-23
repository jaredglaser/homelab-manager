import { describe, expect, it } from 'bun:test';
import type { DeployRecord } from '@/lib/deploy/types';
import {
  buildStackDriftReport,
  getAllowedStackDriftResolutions,
  getStackDriftKindLabel,
  getStackDriftResolutionLabel,
  isDestructiveStackDriftResolution,
  CHANGED_REPOSITORY_MESSAGE,
  LOST_REPOSITORY_MESSAGE,
  MISSING_REPO_COMPOSE_MESSAGE,
} from '@/lib/stacks/stack-drift-service';

const HEAD_SHA = 'sha-head';

describe('repository messages', () => {
  it('pins the sentence for a repository without the deployed commits', () => {
    expect(LOST_REPOSITORY_MESSAGE).toBe(
      'The stacks repository does not have the commits your stacks were deployed from. Check that its storage is mounted, then press Refresh.',
    );
  });

  it('pins the sentence for a repository that changed after the scan', () => {
    expect(CHANGED_REPOSITORY_MESSAGE).toBe(
      'The stacks repository changed since the scan. Check that its storage is mounted, then press Refresh.',
    );
  });
});

const deploy = (overrides?: Partial<DeployRecord>): DeployRecord => ({
  id: 1,
  stack: 'plex',
  host: 'alpha',
  commitSha: HEAD_SHA,
  composeHash: 'repo-hash',
  envHash: 'env-hash',
  status: 'succeeded',
  trigger: 'ui',
  action: 'deploy',
  forceRecreate: false,
  logs: null,
  createdAt: new Date('2026-04-21T00:00:00Z'),
  startedAt: null,
  postSuccess: null,
  ...overrides,
});

const repoStack = (
  overrides?: Partial<{ stack: string; host: string; autoDeploy: boolean; composeHash: string; composeMissing: boolean }>,
) => ({
  stack: 'plex',
  host: 'alpha',
  autoDeploy: false,
  composeHash: 'repo-hash',
  composeMissing: false,
  ...overrides,
});

describe('buildStackDriftReport', () => {
  it('classifies ghost drift when a deployed repo stack is missing on the agent', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([
      {
        kind: 'ghost',
        host: 'alpha',
        stack: 'plex',
        repoComposeHash: 'repo-hash',
        latestDeployStatus: 'succeeded',
      },
    ]);
    expect(report.summary).toEqual({ total: 1, ghost: 1, untracked: 0, content: 0 });
  });

  it('reports a missing repo compose as a scan error instead of content drift', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack({ composeMissing: true })],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', [{ name: 'plex', hasComposeFile: true, composeHash: 'agent-hash' }]]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
    expect(report.summary.total).toBe(0);
    expect(report.scanErrors).toEqual([
      {
        host: 'alpha',
        stack: 'plex',
        message: MISSING_REPO_COMPOSE_MESSAGE,
      },
    ]);
  });

  it('reports a missing repo compose as a scan error instead of ghost drift', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack({ composeMissing: true })],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
    expect(report.summary.total).toBe(0);
    expect(report.scanErrors).toHaveLength(1);
    expect(report.scanErrors[0]).toMatchObject({ host: 'alpha', stack: 'plex' });
  });

  it('does not report a never-deployed repo stack as ghost', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
    expect(report.summary.total).toBe(0);
  });

  it('does not report drift for a stack whose sync status is pending', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy({ commitSha: 'sha-older' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([[
        'alpha',
        [{ name: 'plex', hasComposeFile: true, composeHash: 'agent-hash' }],
      ]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
  });

  it('does not report drift for a stack whose latest deploy is awaiting approval', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy({ status: 'pending' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
  });

  it('does not report drift for a stack whose latest deploy failed', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy({ status: 'failed' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([[
        'alpha',
        [{ name: 'plex', hasComposeFile: true, composeHash: 'agent-hash' }],
      ]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
  });

  it('classifies content drift when a synced stack has a different hash on the agent', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy({ status: 'no_change' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([[
        'alpha',
        [{ name: 'plex', hasComposeFile: true, composeHash: 'agent-hash' }],
      ]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([
      {
        kind: 'content',
        host: 'alpha',
        stack: 'plex',
        repoComposeHash: 'repo-hash',
        agentComposeHash: 'agent-hash',
        latestDeployStatus: 'no_change',
      },
    ]);
  });

  it('reports no drift when a synced stack matches the agent hash', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([[
        'alpha',
        [{ name: 'plex', hasComposeFile: true, composeHash: 'repo-hash' }],
      ]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
  });

  it('classifies untracked drift when the agent has a stack missing from the repo', () => {
    const report = buildStackDriftReport({
      repoStacks: [],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([[
        'alpha',
        [{ name: 'grafana', hasComposeFile: true, composeHash: 'agent-hash' }],
      ]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([
      { kind: 'untracked', host: 'alpha', stack: 'grafana', agentComposeHash: 'agent-hash' },
    ]);
    expect(report.summary).toEqual({ total: 1, ghost: 0, untracked: 1, content: 0 });
  });

  it('reports untracked drift for a never-deployed stack that is only in the manifest on another host', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack({ stack: 'grafana', host: 'bravo' })],
      hosts: [
        { name: 'alpha', dockerEnabled: true },
        { name: 'bravo', dockerEnabled: true },
      ],
      latestDeploys: [],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([
        ['alpha', [{ name: 'grafana', hasComposeFile: true, composeHash: 'agent-hash' }]],
        ['bravo', []],
      ]),
      scanErrors: [],
    });

    expect(report.items).toEqual([
      { kind: 'untracked', host: 'alpha', stack: 'grafana', agentComposeHash: 'agent-hash' },
    ]);
  });

  it('sorts items deterministically by host, stack, then kind', () => {
    const report = buildStackDriftReport({
      repoStacks: [
        repoStack({ stack: 'plex', host: 'bravo', composeHash: 'b-plex' }),
        repoStack({ stack: 'grafana', host: 'alpha', composeHash: 'a-gr' }),
      ],
      hosts: [
        { name: 'bravo', dockerEnabled: true },
        { name: 'alpha', dockerEnabled: true },
      ],
      latestDeploys: [
        deploy({ stack: 'plex', host: 'bravo' }),
        deploy({ id: 2, stack: 'grafana', host: 'alpha' }),
      ],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([
        ['bravo', [{ name: 'sonarr', hasComposeFile: true, composeHash: 'b-sonarr' }]],
        ['alpha', [{ name: 'radarr', hasComposeFile: true, composeHash: 'a-radarr' }]],
      ]),
      scanErrors: [],
    });

    expect(report.items.map((item) => `${item.host}/${item.stack}/${item.kind}`)).toEqual([
      'alpha/grafana/ghost',
      'alpha/radarr/untracked',
      'bravo/plex/ghost',
      'bravo/sonarr/untracked',
    ]);
  });

  it('skips hosts that do not have docker capability', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack({ host: 'noDocker' })],
      hosts: [{ name: 'noDocker', dockerEnabled: false }],
      latestDeploys: [deploy({ host: 'noDocker' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map(),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
    expect(report.summary.total).toBe(0);
  });

  it('skips classification for hosts with scan errors and propagates the error', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map(),
      scanErrors: [{ host: 'alpha', message: 'agent unreachable' }],
    });

    expect(report.items).toEqual([]);
    expect(report.scanErrors).toEqual([{ host: 'alpha', message: 'agent unreachable' }]);
  });

  it('does not report a stack as ghost when the agent could not read its compose file', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      agentStackErrorsByHost: new Map([['alpha', [{ name: 'plex', message: 'EACCES: permission denied' }]]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
    expect(report.summary).toEqual({ total: 0, ghost: 0, untracked: 0, content: 0 });
    expect(report.scanErrors).toEqual([
      { host: 'alpha', stack: 'plex', message: 'EACCES: permission denied' },
    ]);
  });

  it('still classifies the readable stacks on a host with one unreadable compose file', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack(), repoStack({ stack: 'grafana' })],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy(), deploy({ id: 2, stack: 'grafana' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      agentStackErrorsByHost: new Map([['alpha', [{ name: 'plex', message: 'EIO' }]]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([
      {
        kind: 'ghost',
        host: 'alpha',
        stack: 'grafana',
        repoComposeHash: 'repo-hash',
        latestDeployStatus: 'succeeded',
      },
    ]);
    expect(report.scanErrors).toEqual([{ host: 'alpha', stack: 'plex', message: 'EIO' }]);
  });

  it('keeps host-level scan errors alongside per-stack ones', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack(), repoStack({ host: 'beta' })],
      hosts: [
        { name: 'alpha', dockerEnabled: true },
        { name: 'beta', dockerEnabled: true },
      ],
      latestDeploys: [deploy(), deploy({ id: 2, host: 'beta' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      agentStackErrorsByHost: new Map([['alpha', [{ name: 'plex', message: 'EACCES' }]]]),
      scanErrors: [{ host: 'beta', message: 'agent unreachable' }],
    });

    expect(report.items).toEqual([]);
    expect(report.scanErrors).toEqual([
      { host: 'beta', message: 'agent unreachable' },
      { host: 'alpha', stack: 'plex', message: 'EACCES' },
    ]);
  });

  it('treats a null HEAD sha as not synced', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: null,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.items).toEqual([]);
  });

  it('flags an empty agent inventory on a host with repo stacks and no scan error', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack(), repoStack({ stack: 'grafana' })],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy(), deploy({ id: 2, stack: 'grafana' })],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.hostAnomalies).toEqual([
      {
        host: 'alpha',
        message:
          'Agent for host "alpha" returned an empty stack inventory while the repo tracks 2 stack(s) on it. ' +
          "The agent's stacks directory may be missing, misconfigured, or wiped by a container recreation. " +
          'Ghost items for this host may be false.',
      },
    ]);
  });

  it('does not flag the anomaly when the agent reports per-stack read errors', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      agentStackErrorsByHost: new Map([['alpha', [{ name: 'plex', message: 'EACCES' }]]]),
      scanErrors: [],
    });

    expect(report.hostAnomalies).toEqual([]);
    expect(report.scanErrors).toEqual([{ host: 'alpha', stack: 'plex', message: 'EACCES' }]);
  });

  it('does not flag the anomaly when the host scan errored', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [{ host: 'alpha', message: 'agent unreachable' }],
    });

    expect(report.hostAnomalies).toEqual([]);
  });

  it('does not flag the anomaly when the repo has no stacks on the host', () => {
    const report = buildStackDriftReport({
      repoStacks: [],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', []]]),
      scanErrors: [],
    });

    expect(report.hostAnomalies).toEqual([]);
  });

  it('does not flag the anomaly when the agent inventory is non-empty', () => {
    const report = buildStackDriftReport({
      repoStacks: [repoStack()],
      hosts: [{ name: 'alpha', dockerEnabled: true }],
      latestDeploys: [deploy()],
      currentHeadSha: HEAD_SHA,
      agentStacksByHost: new Map([['alpha', [{ name: 'plex', hasComposeFile: true, composeHash: 'hash' }]]]),
      scanErrors: [],
    });

    expect(report.hostAnomalies).toEqual([]);
  });
});

describe('getStackDriftKindLabel', () => {
  it('labels every drift kind', () => {
    expect(getStackDriftKindLabel('ghost')).toBe('Ghost');
    expect(getStackDriftKindLabel('untracked')).toBe('Untracked');
    expect(getStackDriftKindLabel('content')).toBe('Content Drift');
  });
});

describe('getAllowedStackDriftResolutions', () => {
  it('offers both sides for a stack the repo and the host both know about', () => {
    expect(getAllowedStackDriftResolutions('ghost')).toEqual(['trust_repo', 'trust_agent']);
    expect(getAllowedStackDriftResolutions('content')).toEqual(['trust_repo', 'trust_agent']);
  });

  it('offers adopt or remove for a stack the repo does not track', () => {
    expect(getAllowedStackDriftResolutions('untracked')).toEqual(['trust_agent', 'remove']);
  });

  it('labels every offered resolution', () => {
    for (const kind of ['ghost', 'untracked', 'content'] as const) {
      for (const resolution of getAllowedStackDriftResolutions(kind)) {
        expect(getStackDriftResolutionLabel(kind, resolution)).toBeString();
      }
    }
  });
});

describe('isDestructiveStackDriftResolution', () => {
  it('treats deploying to an empty host and adopting an untracked stack as additive', () => {
    expect(isDestructiveStackDriftResolution('ghost', 'trust_repo')).toBe(false);
    expect(isDestructiveStackDriftResolution('untracked', 'trust_agent')).toBe(false);
  });

  it('treats everything that discards a version as destructive', () => {
    expect(isDestructiveStackDriftResolution('ghost', 'trust_agent')).toBe(true);
    expect(isDestructiveStackDriftResolution('untracked', 'remove')).toBe(true);
    expect(isDestructiveStackDriftResolution('content', 'trust_repo')).toBe(true);
    expect(isDestructiveStackDriftResolution('content', 'trust_agent')).toBe(true);
  });
});
