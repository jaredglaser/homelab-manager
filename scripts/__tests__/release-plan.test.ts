import { describe, expect, test } from 'bun:test';
import { CONTEXT, currentMilestone, setStatuses, statusOf, type Milestone, type PullRequest, type Request, type Status } from '../release-plan';

const released: Milestone = { number: 1, title: 'Phones', state: 'closed' };
const current: Milestone = { number: 2, title: 'Deploys', state: 'open' };
const later: Milestone = { number: 3, title: 'Import', state: 'open' };

function pr(number: number, milestone: Milestone | null, ref = 'some-branch'): PullRequest {
  const repo = { full_name: 'o/r' };
  return { number, milestone, user: { login: 'someone' }, head: { ref, sha: `sha${number}`, repo }, base: { repo } };
}
const releasePr = pr(90, null, 'release-please--branches--main');
const dependabotPr = { ...pr(80, null, 'dependabot/npm/x'), user: { login: 'dependabot[bot]' } };

test('the current release is the open milestone created first, in any order', () => {
  expect(currentMilestone([later, current])).toBe(current);
  expect(currentMilestone([current, later])).toBe(current);
  expect(currentMilestone([])).toBeNull();
});

test.each<[string, PullRequest, PullRequest[], Milestone | null, string]>([
  ['current', pr(1, current), [], current, 'success: Part of the current release, "Deploys".'],
  ['later', pr(1, later), [], current, 'pending: Merge this PR after the release "Deploys". If that is out, close its milestone.'],
  ['later, once the current milestone is closed', pr(1, later), [], later, 'success: Part of the current release, "Import".'],
  ['no milestone', pr(1, null), [], current, 'failure: Put this PR in an open milestone. The current one is "Deploys".'],
  ['closed milestone', pr(1, released), [], current, 'failure: Put this PR in an open milestone. The current one is "Deploys".'],
  ['none open', pr(1, null), [], null, 'failure: Create a milestone for the next release and put this PR in it.'],
  ['release PR waits', releasePr, [pr(1, current), pr(2, later), pr(3, current)], current, 'pending: Merge these first, or move them to the next milestone: #1, #3'],
  ['release PR ready', releasePr, [pr(2, later), pr(3, null)], current, 'success: No PR is missing. Do the release checks, then merge.'],
  ['release PR in the milestone itself', { ...releasePr, milestone: current }, [], current, 'success: No PR is missing. Do the release checks, then merge.'],
  ['a fork cannot pass as the release PR', { ...releasePr, head: { ...releasePr.head, repo: { full_name: 'fork/r' } } }, [], current, 'failure: Put this PR in an open milestone. The current one is "Deploys".'],
  ['Dependabot', dependabotPr, [], current, 'success: Dependency updates need no milestone.'],
  ['Dependabot, in a later release', { ...dependabotPr, milestone: later }, [], current, 'success: Dependency updates need no milestone.'],
  ['a branch named like one of Dependabot is not enough', pr(1, null, 'dependabot/npm/x'), [], current, 'failure: Put this PR in an open milestone. The current one is "Deploys".'],
  ['release PR does not wait for Dependabot', releasePr, [{ ...dependabotPr, milestone: current }], current, 'success: No PR is missing. Do the release checks, then merge.'],
  ['release PR, none open', releasePr, [pr(3, null)], null, 'success: No PR is missing. Do the release checks, then merge.'],
])('%s', (_name, subject, others, milestone, expected) => {
  const { state, description } = statusOf(subject, [subject, ...others], milestone);
  expect(`${state}: ${description}`).toBe(expected);
});

describe('setStatuses', () => {
  function fakeGitHub(milestones: Milestone[], prs: PullRequest[], existing: Partial<Record<string, Status>> = {}) {
    const writes: Array<{ method: string; path: string; body?: object }> = [];
    const request: Request = async (method, path, body) => {
      if (method !== 'GET') {
        writes.push({ method, path, body });
        return {};
      }
      const { pathname, searchParams } = new URL(path, 'https://github.test');
      const sha = /^\/commits\/(.+)\/status$/.exec(pathname)?.[1];
      if (sha) return { statuses: existing[sha] ? [{ ...existing[sha], context: CONTEXT }] : [] };
      const end = Number(searchParams.get('page')) * 100;
      return (pathname === '/milestones' ? milestones : prs).slice(end - 100, end);
    };
    return { request, writes };
  }

  test('covers every open PR, past the first page too', async () => {
    const prs = Array.from({ length: 101 }, (_, i) => pr(i, current));
    const { request, writes } = fakeGitHub([later, current], prs);
    await setStatuses(request, false);
    expect(writes).toHaveLength(101);
    expect(writes[100]).toEqual({
      method: 'POST',
      path: '/statuses/sha100',
      body: { ...statusOf(prs[100], prs, current), context: CONTEXT },
    });
  });

  test('a change to one PR looks at that PR and the release PR only', async () => {
    const { request, writes } = fakeGitHub([current], [pr(1, current), pr(2, current), releasePr]);
    await setStatuses(request, false, 2);
    expect(writes.map((w) => w.path)).toEqual(['/statuses/sha2', '/statuses/sha90']);
  });

  test('writes only a status that changed', async () => {
    const same = pr(1, current);
    const moved = pr(2, later);
    const success = statusOf(same, [], current);
    const { request, writes } = fakeGitHub([current, later], [same, moved], { sha1: success, sha2: success });
    await setStatuses(request, false);
    expect(writes.map((w) => w.path)).toEqual(['/statuses/sha2']);
  });

  test('cuts a text to the length GitHub accepts and still sees it as unchanged', async () => {
    const long = { ...current, title: 'x'.repeat(200) };
    const first = fakeGitHub([long], [pr(1, long)]);
    await setStatuses(first.request, false);
    const written = first.writes[0].body as Status;
    expect(written.description).toHaveLength(140);
    expect(written.description).toEndWith('...');

    const second = fakeGitHub([long], [pr(1, long)], { sha1: written });
    await setStatuses(second.request, false);
    expect(second.writes).toEqual([]);
  });

  test('a dry run writes nothing', async () => {
    const { request, writes } = fakeGitHub([current], [pr(1, current)]);
    expect(await setStatuses(request, true)).toHaveLength(1);
    expect(writes).toEqual([]);
  });
});
