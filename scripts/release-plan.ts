#!/usr/bin/env bun
// Sets the "Release plan" status on every open PR. Each milestone is one release. The open one that was
// created first is the current release. Only its PRs may merge, and the release PR waits for all of them.
//
// Usage: bun scripts/release-plan.ts             (needs GH_TOKEN and GITHUB_REPOSITORY)
//        bun scripts/release-plan.ts --dry-run   (prints the statuses, writes nothing)
//        bun scripts/release-plan.ts --close v1.2.3   (closes the current milestone, that release is out)

import { fetchWithRetry } from './fetch-retry';

export interface Milestone {
  number: number;
  title: string;
  state: 'open' | 'closed';
  closed_issues: number;
  description: string | null;
}

export interface PullRequest {
  number: number;
  user: { login: string } | null;
  head: { ref: string; sha: string };
  milestone: Milestone | null;
}

export interface Status {
  state: 'success' | 'pending' | 'failure';
  description: string;
}

export const CONTEXT = 'Release plan';
// GitHub refuses a longer status description.
export const MAX_DESCRIPTION = 140;
const MAX_TITLE = 60;
const MAX_LISTED_PRS = 5;

export function currentMilestone(open: Milestone[]): Milestone | null {
  return open.reduce<Milestone | null>((oldest, m) => (oldest && oldest.number < m.number ? oldest : m), null);
}

function isReleasePr(pr: PullRequest): boolean {
  return pr.head.ref.startsWith('release-please--');
}

function quoted(milestone: Milestone): string {
  const { title } = milestone;
  return `"${title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 3)}...` : title}"`;
}

function numbers(prs: PullRequest[]): string {
  const listed = prs.slice(0, MAX_LISTED_PRS).map((pr) => `#${pr.number}`).join(', ');
  return prs.length > MAX_LISTED_PRS ? `${listed} and ${prs.length - MAX_LISTED_PRS} more` : listed;
}

export function statusOf(pr: PullRequest, prs: PullRequest[], current: Milestone | null): Status {
  const missing = prs.filter((p) => !isReleasePr(p) && current && p.milestone?.number === current.number);
  if (isReleasePr(pr)) {
    if (!current) return { state: 'success', description: 'No milestone is open, so no PR is missing.' };
    if (missing.length === 0) return { state: 'success', description: `No PR is missing from ${quoted(current)}.` };
    return { state: 'pending', description: `Merge these first, or move them to the next milestone: ${numbers(missing)}.` };
  }
  if (!pr.milestone && pr.user?.login === 'dependabot[bot]') {
    const releaseIsNext = current && current.closed_issues > 0 && missing.length === 0 && prs.some(isReleasePr);
    return releaseIsNext
      ? { state: 'pending', description: `Merge this update after the release ${quoted(current)}.` }
      : { state: 'success', description: 'Dependency updates need no milestone.' };
  }
  if (!current) return { state: 'failure', description: 'Create a milestone for the next release and put this PR in it.' };
  if (!pr.milestone) return { state: 'failure', description: `Put this PR in a milestone. The current one is ${quoted(current)}.` };
  if (pr.milestone.state === 'closed') {
    return { state: 'failure', description: `${quoted(pr.milestone)} is already released. Move this PR to an open milestone.` };
  }
  if (pr.milestone.number !== current.number) {
    return { state: 'pending', description: `Merge this PR after the release ${quoted(current)}.` };
  }
  return { state: 'success', description: `Part of the current release, ${quoted(current)}.` };
}

export type Request = (method: string, path: string, body?: object) => Promise<unknown>;

async function listAll<T>(request: Request, path: string, state: 'open' | 'closed' = 'open'): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; ; page++) {
    const batch = (await request('GET', `${path}?state=${state}&per_page=100&page=${page}`)) as T[];
    out.push(...batch);
    if (batch.length < 100) return out;
  }
}

export async function setStatuses(request: Request, repoUrl: string, dryRun: boolean): Promise<string[]> {
  const current = currentMilestone(await listAll<Milestone>(request, '/milestones'));
  const prs = await listAll<PullRequest>(request, '/pulls');
  const lines: string[] = [];
  for (const pr of prs) {
    const status = statusOf(pr, prs, current);
    if (!dryRun) {
      await request('POST', `/statuses/${pr.head.sha}`, {
        ...status,
        context: CONTEXT,
        target_url: current ? `${repoUrl}/milestone/${current.number}` : `${repoUrl}/milestones`,
      });
    }
    lines.push(`#${pr.number} ${status.state}: ${status.description}`);
  }
  return lines;
}

export async function closeCurrentMilestone(request: Request, tag: string): Promise<string> {
  // The note in the description keeps a repeated run from closing the milestone of the next release.
  const note = `Released as ${tag}.`;
  const closed = await listAll<Milestone>(request, '/milestones', 'closed');
  if (closed.some((m) => m.description?.includes(note))) return `The milestone of ${tag} is already closed.`;
  const current = currentMilestone(await listAll<Milestone>(request, '/milestones'));
  if (!current) return 'No milestone is open.';
  await request('PATCH', `/milestones/${current.number}`, {
    state: 'closed',
    description: current.description ? `${current.description}\n\n${note}` : note,
  });
  return `Closed the milestone ${quoted(current)}.`;
}

function githubRequest(token: string, repo: string): Request {
  return async (method, path, body) => {
    const res = await fetchWithRetry(fetch, `https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path} failed: HTTP ${res.status}`);
    const json: unknown = await res.json();
    return json;
  };
}

if (import.meta.main) {
  const { GH_TOKEN: token, GITHUB_REPOSITORY: repo } = process.env;
  if (!token || !repo) throw new Error('GH_TOKEN and GITHUB_REPOSITORY are required');
  const request = githubRequest(token, repo);
  if (process.argv[2] === '--close') {
    const tag = process.argv[3];
    if (!tag) throw new Error('--close needs the tag of the release');
    console.info(await closeCurrentMilestone(request, tag));
  } else {
    const lines = await setStatuses(request, `https://github.com/${repo}`, process.argv[2] === '--dry-run');
    console.info(lines.join('\n'));
  }
}
