import { describe, expect, test } from 'bun:test';
import {
  closeCurrentMilestone,
  CONTEXT,
  currentMilestone,
  MAX_DESCRIPTION,
  setStatuses,
  statusOf,
  type Milestone,
  type PullRequest,
  type Request,
} from '../release-plan';

const released: Milestone = { number: 1, title: 'Phones', state: 'closed', closed_issues: 4, description: null };
const current: Milestone = { number: 2, title: 'Deploys', state: 'open', closed_issues: 1, description: null };
const later: Milestone = { number: 3, title: 'Import', state: 'open', closed_issues: 0, description: null };

function pr(number: number, milestone: Milestone | null, login = 'jared', ref = 'some-branch'): PullRequest {
  return { number, milestone, user: { login }, head: { ref, sha: `sha${number}` } };
}
const releasePr = pr(90, null, 'release-manager[bot]', 'release-please--branches--main');
const dependabotPr = pr(91, null, 'dependabot[bot]', 'dependabot/bun/zod');

function stateOf(subject: PullRequest, others: PullRequest[], milestone: Milestone | null = current): string {
  return statusOf(subject, [subject, ...others], milestone).state;
}

describe('currentMilestone', () => {
  test('is the oldest open one, in any order, and null without one', () => {
    expect(currentMilestone([later, current])).toBe(current);
    expect(currentMilestone([current, later])).toBe(current);
    expect(currentMilestone([])).toBeNull();
  });
});

describe('statusOf', () => {
  test('a PR may merge only in the current release', () => {
    expect(stateOf(pr(1, current), [])).toBe('success');
    expect(stateOf(pr(1, later), [])).toBe('pending');
    expect(stateOf(pr(1, null), [])).toBe('failure');
    expect(stateOf(pr(1, released), [])).toBe('failure');
  });

  test('a PR of the next release may merge once the current milestone is closed', () => {
    expect(stateOf(pr(1, later), [], later)).toBe('success');
  });

  test('without an open milestone a PR fails and the release PR passes', () => {
    expect(stateOf(pr(1, null), [], null)).toBe('failure');
    expect(stateOf(pr(1, released), [], null)).toBe('failure');
    expect(stateOf(releasePr, [], null)).toBe('success');
  });

  test('the release PR waits for the open PRs of the current release only', () => {
    const waiting = statusOf(releasePr, [releasePr, pr(1, current), pr(2, later), pr(3, null)], current);
    expect(waiting.state).toBe('pending');
    expect(waiting.description).toContain('#1.');
    expect(stateOf(releasePr, [pr(2, later), pr(3, null), dependabotPr])).toBe('success');
  });

  test('the release PR does not wait for itself when it is in the milestone', () => {
    expect(stateOf({ ...releasePr, milestone: current }, [])).toBe('success');
  });

  test('a Dependabot PR waits only while the release is the next thing to merge', () => {
    expect(stateOf(dependabotPr, [releasePr, pr(1, current)])).toBe('success');
    expect(stateOf(dependabotPr, [releasePr])).toBe('pending');
    expect(stateOf(dependabotPr, [])).toBe('success');
    expect(stateOf(dependabotPr, [releasePr], { ...current, closed_issues: 0 })).toBe('success');
    expect(stateOf(dependabotPr, [releasePr], null)).toBe('success');
  });

  test.each<[string, PullRequest, PullRequest[], Milestone | null, string]>([
    ['current', pr(1, current), [], current, 'success: Part of the current release, "Deploys".'],
    ['later', pr(1, later), [], current, 'pending: Merge this PR after the release "Deploys".'],
    ['no milestone', pr(1, null), [], current, 'failure: Put this PR in a milestone. The current one is "Deploys".'],
    ['none open', pr(1, null), [], null, 'failure: Create a milestone for the next release and put this PR in it.'],
    ['released', pr(1, released), [], current, 'failure: "Phones" is already released. Move this PR to an open milestone.'],
    ['release PR waits', releasePr, [pr(1, current), pr(2, current)], current, 'pending: Merge these first, or move them to the next milestone: #1, #2.'],
    ['release PR ready', releasePr, [], current, 'success: No PR is missing from "Deploys".'],
    ['release PR, none open', releasePr, [], null, 'success: No milestone is open, so no PR is missing.'],
    ['Dependabot', dependabotPr, [], current, 'success: Dependency updates need no milestone.'],
    ['Dependabot, release next', dependabotPr, [releasePr], current, 'pending: Merge this update after the release "Deploys".'],
  ])('%s: the text says what to do', (_name, subject, others, milestone, expected) => {
    const { state, description } = statusOf(subject, [subject, ...others], milestone);
    expect(`${state}: ${description}`).toBe(expected);
  });

  test('every description fits the limit of GitHub', () => {
    const long = { ...current, title: 'x'.repeat(200) };
    const many = Array.from({ length: 30 }, (_, i) => pr(10_000 + i, long));
    const descriptions = [
      statusOf(releasePr, [releasePr, ...many], long),
      statusOf(releasePr, [releasePr], long),
      statusOf(dependabotPr, [dependabotPr, releasePr], long),
      statusOf(pr(1, long), [], long),
      statusOf(pr(1, later), [], long),
      statusOf(pr(1, null), [], long),
      statusOf(pr(1, { ...long, state: 'closed' }), [], long),
    ].map((status) => status.description);
    expect(descriptions.filter((d) => d.length > MAX_DESCRIPTION)).toEqual([]);
    expect(descriptions[0]).toContain('and 25 more');
  });
});

function fakeGitHub(milestones: Milestone[], prs: PullRequest[]) {
  const writes: Array<{ method: string; path: string; body?: object }> = [];
  const request: Request = async (method, path, body) => {
    if (method !== 'GET') {
      writes.push({ method, path, body });
      return {};
    }
    const { pathname, searchParams } = new URL(path, 'https://github.test');
    const end = Number(searchParams.get('page')) * 100;
    return (pathname === '/milestones' ? milestones.filter((m) => m.state === searchParams.get('state')) : prs).slice(end - 100, end);
  };
  return { request, writes };
}

describe('talking to GitHub', () => {
  test('sets the status on every open PR, past the first page too', async () => {
    const prs = Array.from({ length: 101 }, (_, i) => pr(i, current));
    const { request, writes } = fakeGitHub([later, current], prs);
    await setStatuses(request, 'https://github.test/o/r', false);
    expect(writes).toHaveLength(101);
    expect(writes[100]).toEqual({
      method: 'POST',
      path: '/statuses/sha100',
      body: { ...statusOf(prs[100], prs, current), context: CONTEXT, target_url: 'https://github.test/o/r/milestone/2' },
    });
  });

  test('a dry run writes nothing', async () => {
    const { request, writes } = fakeGitHub([current], [pr(1, current)]);
    expect(await setStatuses(request, 'https://github.test/o/r', true)).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  test('closes the current milestone after a release and keeps its description', async () => {
    const { request, writes } = fakeGitHub([later, { ...current, description: 'Checks' }], []);
    await closeCurrentMilestone(request, 'v0.5.0');
    expect(writes).toEqual([
      { method: 'PATCH', path: '/milestones/2', body: { state: 'closed', description: 'Checks\n\nReleased as v0.5.0.' } },
    ]);
  });

  test('closes nothing when the run is repeated or no milestone is open', async () => {
    const done = { ...released, description: 'Released as v0.5.0.' };
    const repeated = fakeGitHub([done, current], []);
    await closeCurrentMilestone(repeated.request, 'v0.5.0');
    expect(repeated.writes).toEqual([]);

    const noneOpen = fakeGitHub([done], []);
    await closeCurrentMilestone(noneOpen.request, 'v0.5.1');
    expect(noneOpen.writes).toEqual([]);
  });
});
